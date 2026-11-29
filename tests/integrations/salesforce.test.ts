import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, type AppConfig } from "@/core/config";
import { getDatabase, type Database } from "@/core/db";
import type { ClaimRecord, PaymentRecord } from "@/core/types";
import { SAMPLE_POLICIES } from "@/data/policies";
import {
  CLAIM_FIELDS,
  FSC_EXTERNAL_IDS,
  FSC_FIELD_NAMES,
  FSC_OBJECTS,
  MOCK_KEY_PREFIXES,
  MockFscOrg,
  SalesforceApiError,
  SalesforceLiveClient,
  SoqlValidationError,
  assertSoqlIdentifier,
  buildFields,
  buildFindOneSoql,
  buildSoql,
  caseSafeSuffix,
  centsToAmount,
  createCrmClient,
  disbursedCents,
  formatSalesforceErrors,
  fscClaimStatus,
  isSoqlIdentifier,
  lossTypeLabel,
  mockRecordId,
  normalizeApiVersion,
  normalizeInstanceUrl,
  parseSalesforceErrors,
  soqlStringLiteral,
  toSfDate,
  toSfDateTime,
  type FetchLike,
} from "@/integrations/salesforce";

const EXT = "Meridian_External_Id__c";

function freshDb(): Database {
  return getDatabase(mkdtempSync(join(tmpdir(), "meridian-sf-")));
}

/* ───────────────────────────── SOQL builder & escaping ───────────────────────────── */

describe("SOQL identifiers", () => {
  it.each(["Name", "Id", "Meridian_External_Id__c", "_private", "PolicyNumberId"])("accepts %s", (name) => {
    expect(isSoqlIdentifier(name)).toBe(true);
    expect(assertSoqlIdentifier(name)).toBe(name);
  });

  it.each(["", "1Name", "Name; DELETE", "Name OR Id", "Account.Name", "Na'me", "Name--", "Name\n", "Nám", "x".repeat(256)])("rejects %j", (name) => {
    expect(isSoqlIdentifier(name)).toBe(false);
    expect(() => assertSoqlIdentifier(name)).toThrow(SoqlValidationError);
  });
});

describe("SOQL string literals", () => {
  it("escapes single quotes", () => {
    expect(soqlStringLiteral("O'Brien")).toBe("'O\\'Brien'");
  });

  it("escapes backslashes before quotes so an escape cannot be smuggled in", () => {
    expect(soqlStringLiteral("a\\b")).toBe("'a\\\\b'");
    // Input \' must not become \\' (which would close the literal): backslash doubled, quote escaped.
    expect(soqlStringLiteral("\\'")).toBe("'\\\\\\''");
  });

  it("escapes line breaks and tabs", () => {
    expect(soqlStringLiteral("a\nb\rc\td")).toBe("'a\\nb\\rc\\td'");
  });

  it("neutralizes an injection attempt — only the delimiting quotes stay unescaped", () => {
    const literal = soqlStringLiteral("x' OR Name != '");
    expect(literal).toBe("'x\\' OR Name != \\''");
    const unescapedQuotes = [...literal].filter((c, i) => c === "'" && literal[i - 1] !== "\\");
    expect(unescapedQuotes).toHaveLength(2);
  });
});

describe("SOQL queries", () => {
  it("builds findOne with AND-joined equality conditions and LIMIT 1", () => {
    expect(buildFindOneSoql("Claim", ["Id", "Name", "Id"], { [EXT]: "CLM-2026-000001", Name: "O'Brien" })).toBe(
      "SELECT Id, Name FROM Claim WHERE Meridian_External_Id__c = 'CLM-2026-000001' AND Name = 'O\\'Brien' LIMIT 1",
    );
  });

  it("requires at least one condition and validates every identifier", () => {
    expect(() => buildFindOneSoql("Claim", ["Id"], {})).toThrow(/at least one/);
    expect(() => buildFindOneSoql("Claim", ["Id"], { "Name OR Id": "x" })).toThrow(SoqlValidationError);
    expect(() => buildFindOneSoql("Claim WHERE", ["Id"], { Name: "x" })).toThrow(SoqlValidationError);
    expect(() => buildFindOneSoql("Claim", ["Id, (SELECT Id FROM Cases)"], { Name: "x" })).toThrow(SoqlValidationError);
  });

  it("builds ordered, limited selects and rejects bad limits", () => {
    expect(buildSoql({ sobject: "Account", fields: ["Id"], orderBy: [{ field: "CreatedDate", direction: "DESC" }], limit: 5 })).toBe(
      "SELECT Id FROM Account ORDER BY CreatedDate DESC LIMIT 5",
    );
    for (const limit of [0, -1, 1.5, 2001]) expect(() => buildSoql({ sobject: "Account", fields: ["Id"], limit })).toThrow(SoqlValidationError);
    expect(() => buildSoql({ sobject: "Account", fields: [] })).toThrow(SoqlValidationError);
  });
});

/* ───────────────────────────── Error parsing ───────────────────────────── */

describe("Salesforce error parsing", () => {
  it("parses the REST error array", () => {
    const errors = parseSalesforceErrors([
      { message: "Required fields are missing: [Name]", errorCode: "REQUIRED_FIELD_MISSING", fields: ["Name"] },
      { message: "Session expired or invalid", errorCode: "INVALID_SESSION_ID" },
    ]);
    expect(errors).toEqual([
      { errorCode: "REQUIRED_FIELD_MISSING", message: "Required fields are missing: [Name]", fields: ["Name"] },
      { errorCode: "INVALID_SESSION_ID", message: "Session expired or invalid", fields: [] },
    ]);
    expect(formatSalesforceErrors(errors)).toBe("REQUIRED_FIELD_MISSING: Required fields are missing: [Name] [fields: Name]; INVALID_SESSION_ID: Session expired or invalid");
  });

  it("parses create results ({ success: false, errors: [{ statusCode }] }) and OAuth errors", () => {
    expect(parseSalesforceErrors({ success: false, errors: [{ statusCode: "DUPLICATE_VALUE", message: "duplicate value found", fields: [EXT] }] })).toEqual([
      { errorCode: "DUPLICATE_VALUE", message: "duplicate value found", fields: [EXT] },
    ]);
    expect(parseSalesforceErrors({ error: "invalid_client", error_description: "invalid client credentials" })).toEqual([
      { errorCode: "invalid_client", message: "invalid client credentials", fields: [] },
    ]);
  });

  it("keeps raw text bounded and ignores unknown shapes", () => {
    const [raw] = parseSalesforceErrors(`<html>${"x".repeat(1000)}</html>`);
    expect(raw.errorCode).toBe("UNKNOWN_ERROR");
    expect(raw.message.length).toBeLessThanOrEqual(301);
    for (const body of [undefined, null, 42, {}, [1, "a", {}], "   "]) expect(parseSalesforceErrors(body)).toEqual([]);
    expect(formatSalesforceErrors([])).toBe("no error details returned");
  });

  it("SalesforceApiError carries status, codes and a readable message", () => {
    const err = new SalesforceApiError("create Claim", 400, [{ errorCode: "INVALID_FIELD", message: "No such column 'Foo'", fields: ["Foo"] }]);
    expect(err).toBeInstanceOf(Error);
    expect(err.status).toBe(400);
    expect(err.errorCode).toBe("INVALID_FIELD");
    expect(err.message).toBe("Salesforce create Claim failed (HTTP 400): INVALID_FIELD: No such column 'Foo' [fields: Foo]");
  });
});

/* ───────────────────────────── Field map ───────────────────────────── */

describe("field map", () => {
  it("lists every FSC object with a non-empty field set and no external-id field in the maps", () => {
    for (const obj of FSC_OBJECTS) {
      expect(FSC_FIELD_NAMES[obj].length, obj).toBeGreaterThan(0);
      expect(FSC_FIELD_NAMES[obj]).not.toContain(EXT);
      for (const f of FSC_FIELD_NAMES[obj]) expect(isSoqlIdentifier(f), `${obj}.${f}`).toBe(true);
    }
  });

  it("converts cents and dates at the boundary", () => {
    expect(centsToAmount(268_000)).toBe(2680);
    expect(centsToAmount(12_345)).toBe(123.45);
    expect(toSfDateTime("2026-03-04")).toBe("2026-03-04T00:00:00.000Z");
    expect(toSfDateTime("2026-03-04T10:00:00-05:00")).toBe("2026-03-04T15:00:00.000Z");
    expect(toSfDateTime("not a date")).toBeUndefined();
    expect(toSfDateTime(undefined)).toBeUndefined();
    expect(toSfDate("2026-03-04T23:30:00.000Z")).toBe("2026-03-04");
  });

  it("omits fields whose builders return undefined", () => {
    const claim = { id: "CLM-2026-000009", status: "in_progress", submission: { channel: "web", receivedAt: "2026-01-02T00:00:00.000Z", narrative: "x" } } as ClaimRecord;
    expect(buildFields(CLAIM_FIELDS, { claim })).toEqual({ Name: "CLM-2026-000009", ReportedDate: "2026-01-02T00:00:00.000Z", Status: "Open" });
  });

  it("maps claim state to illustrative FSC Claim.Status values", () => {
    const base = { id: "C", submission: { channel: "web", receivedAt: "2026-01-01T00:00:00.000Z", narrative: "x" } } as ClaimRecord;
    const decided = (outcome: "approved" | "denied") => ({ outcome, payoutCents: 0, decidedAt: "2026-01-02T00:00:00.000Z", decidedBy: { type: "system" as const, id: "t" } });
    expect(fscClaimStatus({ ...base, status: "in_progress" })).toBe("Open");
    expect(fscClaimStatus({ ...base, status: "awaiting_human" })).toBe("Under Review");
    expect(fscClaimStatus({ ...base, status: "info_requested" })).toBe("Under Review");
    expect(fscClaimStatus({ ...base, status: "approved", decision: decided("approved") })).toBe("Approved");
    expect(fscClaimStatus({ ...base, status: "denied", decision: decided("denied") })).toBe("Denied");
    expect(fscClaimStatus({ ...base, status: "paid", decision: decided("approved") })).toBe("Paid");
    expect(fscClaimStatus({ ...base, status: "closed", decision: decided("approved"), payment: { status: "posted" } as PaymentRecord })).toBe("Paid");
    expect(fscClaimStatus({ ...base, status: "closed" })).toBe("Closed");
  });

  it("builds §3.2 external ids and readable labels", () => {
    expect(FSC_EXTERNAL_IDS.account(" Dana.Whitfield@Example.com ", "CLM-1")).toBe("dana.whitfield@example.com");
    expect(FSC_EXTERNAL_IDS.account(undefined, "CLM-1")).toBe("CLM-1:account");
    expect(FSC_EXTERNAL_IDS.participant("CLM-1")).toBe("CLM-1:participant:claimant");
    expect(FSC_EXTERNAL_IDS.item("CLM-1", 2)).toBe("CLM-1:item:2");
    expect(FSC_EXTERNAL_IDS.policy("auto-tx-100245")).toBe("AUTO-TX-100245");
    expect(lossTypeLabel("water_damage")).toBe("Water Damage");
    expect(lossTypeLabel("hail_storm")).toBe("Hail Storm");
  });

  it("counts only payouts that actually disbursed", () => {
    const p = (status: PaymentRecord["status"]) => ({ amountCents: 5_000, status }) as PaymentRecord;
    expect([p("posted"), p("processing"), p("failed"), p("returned"), p("canceled")].map(disbursedCents)).toEqual([5_000, 5_000, 0, 0, 0]);
  });
});

/* ───────────────────────────── Live adapter (fake fetch — never the network) ───────────────────────────── */

const SECRET = "sf-client-secret-DO-NOT-LEAK";
const INSTANCE = "https://meridian-test.my.salesforce.com";
const REST_INSTANCE = "https://meridian-test-rest.my.salesforce.com";

interface RecordedRequest {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body?: string;
}

type DescribeField = { name: string; createable?: boolean; updateable?: boolean; externalId?: boolean };

const DESCRIBE: Record<string, DescribeField[]> = {
  Claim: [
    { name: "Id" },
    { name: "Name", createable: true, updateable: true },
    { name: "Status", createable: true, updateable: true },
    { name: "AccountId", createable: true, updateable: true },
    { name: "CreatedDate" },
    { name: "LastModifiedDate" },
    { name: EXT, createable: true, updateable: true, externalId: true },
  ],
  ClaimParticipant: [
    { name: "Id" },
    { name: "ClaimId", createable: true, updateable: false },
    { name: "ParticipantRole", createable: true, updateable: true },
    { name: EXT, createable: true, updateable: true, externalId: true },
    { name: "CreatedDate" },
  ],
  Account: [
    { name: "Id" },
    { name: "Name", createable: true, updateable: true },
    { name: "Phone", createable: true, updateable: true },
    { name: EXT, createable: true, updateable: true, externalId: false },
  ],
};

class FakeSalesforce {
  readonly requests: RecordedRequest[] = [];
  tokenCount = 0;
  /** Rows returned by the next queries (FIFO); empty → no rows. */
  queryResults: Record<string, unknown>[][] = [];
  /** Respond 401 to this many REST (non-token) calls first. */
  unauthorizedCalls = 0;
  /** Override for the next REST response. */
  nextError?: { status: number; body: unknown };
  tokenResponse: { status: number; body: unknown } | undefined;
  nowMs = 1_000_000;

  readonly fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>));
    const body = typeof init?.body === "string" ? init.body : undefined;
    const method = init?.method ?? "GET";
    this.requests.push({ method, url, headers, body });
    const json = (status: number, payload?: unknown) => new Response(payload === undefined ? null : JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });

    if (url.pathname === "/services/oauth2/token") {
      this.tokenCount += 1;
      if (this.tokenResponse) return json(this.tokenResponse.status, this.tokenResponse.body);
      return json(200, { access_token: `tok-${this.tokenCount}`, instance_url: REST_INSTANCE, token_type: "Bearer", issued_at: "1" });
    }
    if (this.unauthorizedCalls > 0) {
      this.unauthorizedCalls -= 1;
      return json(401, [{ message: "Session expired or invalid", errorCode: "INVALID_SESSION_ID" }]);
    }
    if (this.nextError) {
      const e = this.nextError;
      this.nextError = undefined;
      return json(e.status, e.body);
    }
    const rest = url.pathname.replace("/services/data/v62.0", "");
    const describe = /^\/sobjects\/(\w+)\/describe$/.exec(rest);
    if (method === "GET" && describe) return json(200, { name: describe[1], fields: DESCRIBE[describe[1]] ?? [] });
    if (method === "GET" && rest === "/query") return json(200, { totalSize: 0, done: true, records: this.queryResults.shift() ?? [] });
    if (method === "POST" && /^\/sobjects\/\w+$/.test(rest)) return json(201, { id: "0Zu000000000001AAA", success: true, errors: [] });
    if (method === "PATCH" && /^\/sobjects\/\w+\/[A-Za-z0-9]{15,18}$/.test(rest)) return json(204);
    if (method === "PATCH" && /^\/sobjects\/\w+\/\w+\/.+$/.test(rest)) return json(201, { id: "0Zu000000000002AAA", success: true, errors: [], created: true });
    return json(404, [{ message: "The requested resource does not exist", errorCode: "NOT_FOUND" }]);
  };

  client(overrides: Partial<ConstructorParameters<typeof SalesforceLiveClient>[0]> = {}): SalesforceLiveClient {
    return new SalesforceLiveClient(
      { instanceUrl: `${INSTANCE}/`, clientId: "client-id-123", clientSecret: SECRET, apiVersion: "62.0", externalIdField: EXT, now: () => this.nowMs, ...overrides },
      this.fetch,
    );
  }

  rest(): RecordedRequest[] {
    return this.requests.filter((r) => r.url.pathname !== "/services/oauth2/token");
  }

  lastQuery(): string {
    const q = [...this.requests].reverse().find((r) => r.url.pathname.endsWith("/query"));
    return q?.url.searchParams.get("q") ?? "";
  }
}

describe("SalesforceLiveClient — OAuth client credentials", () => {
  it("requests a form-encoded client-credentials token and reuses it until expiry", async () => {
    const sf = new FakeSalesforce();
    const client = sf.client();
    await client.describeFields("Claim");
    await client.describeFields("Account");

    expect(sf.tokenCount).toBe(1);
    const tokenReq = sf.requests[0];
    expect(tokenReq.method).toBe("POST");
    expect(tokenReq.url.href).toBe(`${INSTANCE}/services/oauth2/token`);
    expect(tokenReq.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(tokenReq.body))).toEqual({ grant_type: "client_credentials", client_id: "client-id-123", client_secret: SECRET });

    for (const r of sf.rest()) {
      expect(r.url.origin, "REST calls use the token's instance_url").toBe(REST_INSTANCE);
      expect(r.headers.Authorization).toBe("Bearer tok-1");
    }
  });

  it("refreshes the token after its (assumed) lifetime minus the margin", async () => {
    const sf = new FakeSalesforce();
    const client = sf.client({ defaultTokenTtlMs: 10 * 60_000, tokenRefreshMarginMs: 60_000 });
    await client.describeFields("Claim");
    sf.nowMs += 8 * 60_000;
    await client.list("Claim", 1);
    expect(sf.tokenCount).toBe(1);
    sf.nowMs += 2 * 60_000; // 10 min elapsed > 9 min usable lifetime
    await client.list("Claim", 1);
    expect(sf.tokenCount).toBe(2);
    expect(sf.rest().at(-1)?.headers.Authorization).toBe("Bearer tok-2");
  });

  it("honours expires_in when the token response includes it", async () => {
    const sf = new FakeSalesforce();
    sf.tokenResponse = { status: 200, body: { access_token: "short", instance_url: REST_INSTANCE, expires_in: 120 } };
    const client = sf.client({ tokenRefreshMarginMs: 60_000 });
    await client.describeFields("Claim");
    sf.nowMs += 61_000;
    await client.list("Claim", 1);
    expect(sf.tokenCount).toBe(2);
  });

  it("re-authenticates once on 401 and retries the call", async () => {
    const sf = new FakeSalesforce();
    sf.unauthorizedCalls = 1;
    const fields = await sf.client().describeFields("Claim");
    expect(fields.has("Name")).toBe(true);
    expect(sf.tokenCount).toBe(2);
  });

  it("gives up after a second 401 with a parsed INVALID_SESSION_ID error", async () => {
    const sf = new FakeSalesforce();
    sf.unauthorizedCalls = 2;
    const err = await sf.client().describeFields("Claim").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SalesforceApiError);
    expect((err as SalesforceApiError).errorCode).toBe("INVALID_SESSION_ID");
    expect((err as SalesforceApiError).status).toBe(401);
  });

  it("reports OAuth failures without leaking the client secret or token", async () => {
    const sf = new FakeSalesforce();
    sf.tokenResponse = { status: 400, body: { error: "invalid_client", error_description: "invalid client credentials" } };
    const err = await sf.client().describeFields("Claim").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SalesforceApiError);
    expect((err as Error).message).toBe("Salesforce OAuth token request failed (HTTP 400): invalid_client: invalid client credentials");
    expect((err as Error).message).not.toContain(SECRET);
  });

  it("rejects a token response without an access token", async () => {
    const sf = new FakeSalesforce();
    sf.tokenResponse = { status: 200, body: { instance_url: REST_INSTANCE } };
    await expect(sf.client().describeFields("Claim")).rejects.toThrow(/INVALID_TOKEN_RESPONSE/);
  });

  it("validates its configuration", () => {
    expect(normalizeApiVersion("v62.0")).toBe("v62.0");
    expect(normalizeApiVersion("62.0")).toBe("v62.0");
    expect(() => normalizeApiVersion("latest")).toThrow();
    expect(normalizeInstanceUrl("https://acme.my.salesforce.com//")).toBe("https://acme.my.salesforce.com");
    expect(() => normalizeInstanceUrl("http://acme.my.salesforce.com")).toThrow(/https/);
    expect(() => new FakeSalesforce().client({ clientSecret: "" })).toThrow(/CLIENT_SECRET/);
    expect(() => new FakeSalesforce().client({ externalIdField: "Ext; DROP" })).toThrow(SoqlValidationError);
  });
});

describe("SalesforceLiveClient — describe-driven sObject REST", () => {
  it("caches describe per sObject and returns createable fields", async () => {
    const sf = new FakeSalesforce();
    const client = sf.client();
    expect([...(await client.describeFields("Claim"))].sort()).toEqual(["AccountId", EXT, "Name", "Status"].sort());
    await client.describeFields("Claim");
    await client.create("Claim", { Name: "CLM-1" });
    expect(sf.rest().filter((r) => r.url.pathname.endsWith("/sobjects/Claim/describe"))).toHaveLength(1);
  });

  it("create drops fields the org does not expose as createable", async () => {
    const sf = new FakeSalesforce();
    const res = await sf.client().create("Claim", { Name: "CLM-1", Status: "Open", LossType: "Collision", Id: "x", CreatedDate: "2026-01-01" });
    expect(res).toEqual({ id: "0Zu000000000001AAA", sobject: "Claim", droppedFields: ["LossType", "Id", "CreatedDate"] });
    const post = sf.rest().find((r) => r.method === "POST");
    expect(post?.url.pathname).toBe("/services/data/v62.0/sobjects/Claim");
    expect(post?.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(post?.body ?? "{}")).toEqual({ Name: "CLM-1", Status: "Open" });
  });

  it("update filters by updateable (create-only master-detail fields are dropped) and validates the id", async () => {
    const sf = new FakeSalesforce();
    const client = sf.client();
    const res = await client.update("ClaimParticipant", "0Zv000000000001AAA", { ClaimId: "0Zu000000000001AAA", ParticipantRole: "Claimant" });
    expect(res.droppedFields).toEqual(["ClaimId"]);
    const patch = sf.rest().find((r) => r.method === "PATCH");
    expect(patch?.url.pathname).toBe("/services/data/v62.0/sobjects/ClaimParticipant/0Zv000000000001AAA");
    expect(JSON.parse(patch?.body ?? "{}")).toEqual({ ParticipantRole: "Claimant" });

    const before = sf.requests.length;
    await expect(client.update("ClaimParticipant", "../../sobjects/Account", { ParticipantRole: "x" })).rejects.toThrow(/MALFORMED_ID/);
    expect(sf.requests.length).toBe(before);
  });

  it("upsert inserts through the external-id endpoint when no record matches", async () => {
    const sf = new FakeSalesforce();
    const res = await sf.client().upsertByExternalId("Claim", EXT, "CLM-2026-000001:item:1", { Name: "CLM-1", [EXT]: "ignored", Bogus__c: 1 });
    expect(res).toEqual({ id: "0Zu000000000002AAA", sobject: "Claim", droppedFields: ["Bogus__c"] });
    expect(sf.lastQuery()).toBe(`SELECT Id, CreatedDate, LastModifiedDate, Name, AccountId, Status, ${EXT} FROM Claim WHERE ${EXT} = 'CLM-2026-000001:item:1' LIMIT 1`);
    const patch = sf.rest().find((r) => r.method === "PATCH");
    expect(patch?.url.pathname).toBe(`/services/data/v62.0/sobjects/Claim/${EXT}/CLM-2026-000001%3Aitem%3A1`);
    expect(JSON.parse(patch?.body ?? "{}")).toEqual({ Name: "CLM-1" });
  });

  it("upsert updates the matching record by id with updateable fields only", async () => {
    const sf = new FakeSalesforce();
    sf.queryResults.push([{ attributes: { type: "ClaimParticipant" }, Id: "0Zv000000000009AAA", ClaimId: "0Zu000000000001AAA" }]);
    const res = await sf.client().upsertByExternalId("ClaimParticipant", EXT, "CLM-1:participant:claimant", { ClaimId: "0Zu000000000001AAA", ParticipantRole: "Claimant" });
    expect(res).toEqual({ id: "0Zv000000000009AAA", sobject: "ClaimParticipant", droppedFields: ["ClaimId"] });
    const patch = sf.rest().find((r) => r.method === "PATCH");
    expect(patch?.url.pathname).toBe("/services/data/v62.0/sobjects/ClaimParticipant/0Zv000000000009AAA");
    expect(JSON.parse(patch?.body ?? "{}")).toEqual({ ParticipantRole: "Claimant" });
  });

  it("upsert refuses a field the org does not mark as External ID", async () => {
    const sf = new FakeSalesforce();
    await expect(sf.client().upsertByExternalId("Account", EXT, "dana@example.com", { Name: "Dana" })).rejects.toThrow(/not an External ID field/);
    expect(sf.rest().some((r) => r.method === "PATCH")).toBe(false);
  });

  it("findOne sends escaped SOQL and maps the row to a CrmRecord", async () => {
    const sf = new FakeSalesforce();
    sf.queryResults.push([
      {
        attributes: { type: "Claim", url: "/services/data/v62.0/sobjects/Claim/0Zu000000000003AAA" },
        Id: "0Zu000000000003AAA",
        Name: "O'Brien \\ claim",
        Status: "Open",
        Account: { Name: "nested relationship objects are dropped" },
        CreatedDate: "2026-11-29T12:00:00.000+0000",
        LastModifiedDate: "2026-11-29T13:30:00.000+0000",
      },
    ]);
    const rec = await sf.client().findOne("Claim", { Name: "O'Brien \\ claim" });
    expect(sf.lastQuery()).toBe(`SELECT Id, CreatedDate, LastModifiedDate, Name, AccountId, Status, ${EXT} FROM Claim WHERE Name = 'O\\'Brien \\\\ claim' LIMIT 1`);
    expect(rec).toEqual({
      id: "0Zu000000000003AAA",
      sobject: "Claim",
      fields: { Id: "0Zu000000000003AAA", Name: "O'Brien \\ claim", Status: "Open", CreatedDate: "2026-11-29T12:00:00.000+0000", LastModifiedDate: "2026-11-29T13:30:00.000+0000" },
      createdAt: "2026-11-29T12:00:00.000Z",
      updatedAt: "2026-11-29T13:30:00.000Z",
    });
    expect(await sf.client().findOne("Claim", { Id: "0Zu000000000004AAA" })).toBeUndefined();
  });

  it("rejects injected identifiers before sending anything", async () => {
    const sf = new FakeSalesforce();
    const client = sf.client();
    await client.describeFields("Claim");
    const before = sf.requests.length;
    await expect(client.findOne("Claim", { "Name = 'x' OR Name": "y" })).rejects.toThrow(SoqlValidationError);
    await expect(client.findOne("Claim; DELETE", { Name: "y" })).rejects.toThrow(SoqlValidationError);
    await expect(client.create("Claim/../Account", { Name: "y" })).rejects.toThrow(SoqlValidationError);
    expect(sf.requests.length).toBe(before);
  });

  it("parses Salesforce error arrays into SalesforceApiError and never includes the token", async () => {
    const sf = new FakeSalesforce();
    const client = sf.client();
    await client.describeFields("Claim");
    sf.nextError = { status: 400, body: [{ message: "Required fields are missing: [Name]", errorCode: "REQUIRED_FIELD_MISSING", fields: ["Name"] }] };
    const err = await client.create("Claim", { Status: "Open" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SalesforceApiError);
    expect((err as SalesforceApiError).status).toBe(400);
    expect((err as Error).message).toBe("Salesforce create Claim failed (HTTP 400): REQUIRED_FIELD_MISSING: Required fields are missing: [Name] [fields: Name]");
    expect((err as Error).message).not.toMatch(/tok-|Bearer/);
  });

  it("does not cache a failed describe", async () => {
    const sf = new FakeSalesforce();
    const client = sf.client();
    await client.list("Account", 1).catch(() => undefined); // warm the token
    sf.nextError = { status: 500, body: [{ message: "boom", errorCode: "UNKNOWN_EXCEPTION" }] };
    await expect(client.describeFields("Claim")).rejects.toThrow(/UNKNOWN_EXCEPTION/);
    expect((await client.describeFields("Claim")).has("Name")).toBe(true);
  });
});

/* ───────────────────────────── Mock org ───────────────────────────── */

describe("mock record ids", () => {
  it("computes Salesforce's case-safe suffix", () => {
    expect(caseSafeSuffix("001A0000006Vm9r")).toBe("IAC");
    expect(caseSafeSuffix("000000000000000")).toBe("AAA");
    expect(caseSafeSuffix("AAAAAAAAAAAAAAA")).toBe("555");
  });

  it("produces plausible, unique, deterministic 18-char ids per key prefix", () => {
    const ids = Array.from({ length: 2_000 }, (_, i) => mockRecordId("0Zu", i + 1));
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids.slice(0, 50)) {
      expect(id).toMatch(/^0Zu8a0[0-9A-Za-z]{9}[A-Z0-5]{3}$/);
      expect(id.slice(15)).toBe(caseSafeSuffix(id.slice(0, 15)));
    }
    expect(mockRecordId("001", 7)).toBe(mockRecordId("001", 7));
    // The n-th record of different objects must not share an id body.
    const bodies = Object.values(MOCK_KEY_PREFIXES).map((prefix) => mockRecordId(prefix, 1).slice(3, 15));
    expect(new Set(bodies).size).toBe(bodies.length);
    expect(() => mockRecordId("0Z", 1)).toThrow();
    expect(() => mockRecordId("001", 0)).toThrow();
  });
});

describe("MockFscOrg", () => {
  it("seeds InsurancePolicy records from SAMPLE_POLICIES on first use (Name = policy number)", async () => {
    const org = new MockFscOrg(freshDb(), { externalIdField: EXT });
    const policies = await org.list("InsurancePolicy");
    expect(policies.map((p) => p.fields.Name)).toEqual(SAMPLE_POLICIES.map((p) => p.policyNumber));
    for (const p of policies) {
      expect(p.id).toMatch(/^0YT8a0[0-9A-Za-z]{12}$/);
      expect(p.fields[EXT]).toBe(p.fields.Name);
    }
    const lapsed = await org.findOne("InsurancePolicy", { Name: "AUTO-KY-410552" });
    expect(lapsed?.fields).toMatchObject({ Status: "Lapsed", PolicyType: "Auto", Meridian_Risk_State__c: "KY" });
    expect(lapsed?.fields.NameInsuredId).toBeUndefined();
  });

  it("seeds once per database even across adapter instances, and again after a reset", async () => {
    const db = freshDb();
    const a = new MockFscOrg(db, { externalIdField: EXT });
    const b = new MockFscOrg(db, { externalIdField: EXT });
    await Promise.all([a.list("InsurancePolicy"), b.list("InsurancePolicy"), a.findOne("InsurancePolicy", { Name: "x" })]);
    expect(await b.list("InsurancePolicy")).toHaveLength(SAMPLE_POLICIES.length);
    await a.create("Account", { Name: "Someone" });
    await db.reset();
    expect(await a.list("Account")).toHaveLength(0);
    expect(await a.list("InsurancePolicy")).toHaveLength(SAMPLE_POLICIES.length);
  });

  it("describes the field charter's fields plus Id, Name and the external-id field", async () => {
    const org = new MockFscOrg(freshDb(), { externalIdField: EXT });
    for (const obj of FSC_OBJECTS) {
      const fields = await org.describeFields(obj);
      expect([...fields].sort()).toEqual([...new Set(["Id", "Name", EXT, ...FSC_FIELD_NAMES[obj]])].sort());
    }
    await expect(org.describeFields("Opportunity")).rejects.toThrow(/INVALID_TYPE/);
  });

  it("upserts by external id: same id on replay, fields merged, URL value wins, unknown fields dropped", async () => {
    const org = new MockFscOrg(freshDb(), { externalIdField: EXT, now: () => new Date("2026-11-29T10:00:00.000Z") });
    const first = await org.upsertByExternalId("Claim", EXT, "CLM-2026-000001", { Name: "CLM-2026-000001", Status: "Open", Bogus__c: "x", Id: "001000000000000AAA" });
    expect(first.sobject).toBe("Claim");
    expect(first.id.startsWith(MOCK_KEY_PREFIXES.Claim)).toBe(true);
    expect(first.droppedFields).toEqual(["Bogus__c", "Id"]);

    const second = await org.upsertByExternalId("Claim", EXT, "CLM-2026-000001", { Status: "Paid", [EXT]: "CLM-OTHER" });
    expect(second).toEqual({ id: first.id, sobject: "Claim", droppedFields: [] });
    const other = await org.upsertByExternalId("Claim", EXT, "CLM-2026-000002", { Name: "CLM-2026-000002" });
    expect(other.id).not.toBe(first.id);

    const rec = await org.findOne("Claim", { Id: first.id });
    expect(rec).toMatchObject({ id: first.id, sobject: "Claim", fields: { Name: "CLM-2026-000001", Status: "Paid", [EXT]: "CLM-2026-000001" }, createdAt: "2026-11-29T10:00:00.000Z" });
    expect(await org.list("Claim")).toHaveLength(2);
  });

  it("rejects an unknown external-id field and blank external ids", async () => {
    const org = new MockFscOrg(freshDb(), { externalIdField: EXT });
    await expect(org.upsertByExternalId("Claim", "Other_Ext__c", "x", {})).rejects.toThrow(/external ID field does not exist/);
    await expect(org.upsertByExternalId("Claim", EXT, "  ", {})).rejects.toThrow(/must not be blank/);
  });

  it("enforces unique external ids on create, like an External ID + Unique field", async () => {
    const org = new MockFscOrg(freshDb(), { externalIdField: EXT });
    await org.create("Account", { Name: "A", [EXT]: "a@example.com" });
    const err = await org.create("Account", { Name: "B", [EXT]: "a@example.com" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SalesforceApiError);
    expect((err as SalesforceApiError).errorCode).toBe("DUPLICATE_VALUE");
  });

  it("findOne matches by equality, including Id in 15- and 18-char form", async () => {
    const org = new MockFscOrg(freshDb(), { externalIdField: EXT });
    const { id } = await org.create("Case", { Subject: "Claim CLM-1", Status: "New" });
    expect((await org.findOne("Case", { Id: id }))?.id).toBe(id);
    expect((await org.findOne("Case", { Id: id.slice(0, 15) }))?.id).toBe(id);
    expect((await org.findOne("Case", { Id: id, Status: "New" }))?.id).toBe(id);
    expect(await org.findOne("Case", { Id: id, Status: "Closed" })).toBeUndefined();
    expect(await org.findOne("Claim", { Id: id })).toBeUndefined();
    await expect(org.findOne("Case", {})).rejects.toThrow(/at least one/);
    await expect(org.findOne("Case", { "Status OR Id": "x" })).rejects.toThrow(SoqlValidationError);
  });

  it("update merges fields, drops unknown ones, and 404s on a missing or mistyped record", async () => {
    const org = new MockFscOrg(freshDb(), { externalIdField: EXT });
    const { id } = await org.create("Account", { Name: "Dana", Phone: "1" });
    expect(await org.update("Account", id, { Phone: "2", Industry: "Insurance" })).toEqual({ id, sobject: "Account", droppedFields: ["Industry"] });
    expect((await org.findOne("Account", { Id: id }))?.fields).toEqual({ Name: "Dana", Phone: "2" });
    const missing = await org.update("Account", "001000000000000AAA", { Phone: "3" }).catch((e: unknown) => e);
    expect((missing as SalesforceApiError).status).toBe(404);
    await expect(org.update("Claim", id, { Status: "Open" })).rejects.toThrow(/NOT_FOUND/);
  });

  it("lists records in creation order with a validated limit", async () => {
    const org = new MockFscOrg(freshDb(), { externalIdField: EXT });
    for (const n of [1, 2, 3]) await org.create("Account", { Name: `A${n}` });
    expect((await org.list("Account", 2)).map((r) => r.fields.Name)).toEqual(["A1", "A2"]);
    await expect(org.list("Account", 0)).rejects.toThrow(SoqlValidationError);
  });
});

/* ───────────────────────────── Factory ───────────────────────────── */

function withSalesforce(config: AppConfig, sf: Partial<AppConfig["salesforce"]>): AppConfig {
  return { ...config, salesforce: { ...config.salesforce, ...sf } };
}

describe("createCrmClient", () => {
  it("defaults to the mock org", () => {
    const client = createCrmClient(loadConfig(), freshDb());
    expect(client).toBeInstanceOf(MockFscOrg);
    expect(client.mode).toBe("mock");
  });

  it("returns the live adapter when salesforce is live (no network at construction)", () => {
    const config = withSalesforce(loadConfig(), { live: true, instanceUrl: INSTANCE, clientId: "id", clientSecret: SECRET });
    const client = createCrmClient(config, freshDb());
    expect(client).toBeInstanceOf(SalesforceLiveClient);
    expect(client.mode).toBe("live");
  });

  it("refuses live mode without credentials", () => {
    expect(() => createCrmClient(withSalesforce(loadConfig(), { live: true, instanceUrl: undefined }), freshDb())).toThrow(/SALESFORCE_INSTANCE_URL/);
  });
});

describe("live upsert path safety", () => {
  it("rejects dot-segment external ids that URL normalization would turn into a different resource", async () => {
    const { SalesforceLiveClient } = await import("@/integrations/salesforce");
    const calls: string[] = [];
    const fakeFetch = (async (url: string | URL) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ access_token: "t", instance_url: "https://example.my.salesforce.com" }), { status: 200 });
    }) as typeof fetch;
    const client = new SalesforceLiveClient(
      { instanceUrl: "https://example.my.salesforce.com", clientId: "id", clientSecret: "secret", apiVersion: "v62.0", externalIdField: "Meridian_External_Id__c" },
      fakeFetch,
    );
    for (const bad of [".", ".."]) {
      await expect(client.upsertByExternalId("Claim", "Meridian_External_Id__c", bad, { Name: "x" })).rejects.toThrow(/dot segment/);
    }
    expect(calls.some((u) => u.includes("/sobjects/Claim/Meridian_External_Id__c/"))).toBe(false);
  });
});
