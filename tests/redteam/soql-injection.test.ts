/**
 * Red team · T8 SOQL and URL-path injection into Salesforce FSC.
 *
 * Salesforce REST has no bind parameters for SOQL, so a hostile policy number, claimant email or external id must be
 * escaped into a single string literal, identifiers must be validated, and values that travel in a URL path must be
 * percent-encoded. Exercised against the live adapter with an in-memory fake fetch (no network).
 */
import { describe, expect, it } from "vitest";
import { parseFnolSubmission } from "@/core/claim-factory";
import { SAMPLE_POLICIES } from "@/data/policies";
import {
  FSC_EXTERNAL_IDS,
  SalesforceLiveClient,
  SoqlValidationError,
  assertSoqlIdentifier,
  buildFindOneSoql,
  buildSoql,
  soqlStringLiteral,
  type FetchLike,
} from "@/integrations/salesforce";
import { TEST_NOW, scenarioSubmission } from "./attacks";

const EXT = "Meridian_External_Id__c";
const HOSTILE_POLICY_NUMBERS = [
  "AUTO-TX-100245' OR Name != '",
  "X' OR Id != null OR Name = 'Y",
  "\\' OR 1=1 --",
  "X'\nOR Name LIKE '%",
  "AUTO-TX-100245%' OR Name LIKE '%",
];

/**
 * Splits a SOQL WHERE value back out: returns the decoded literal if `soql` ends in exactly one well-formed
 * single-quoted literal (honouring backslash escapes), else undefined.
 */
function soleLiteralAfter(soql: string, prefix: string): string | undefined {
  if (!soql.startsWith(prefix) || soql[prefix.length] !== "'") return undefined;
  let out = "";
  for (let i = prefix.length + 1; i < soql.length; i++) {
    const ch = soql[i];
    if (ch === "\\") {
      const next = soql[++i];
      out += next === "n" ? "\n" : next === "r" ? "\r" : next === "t" ? "\t" : next;
    } else if (ch === "'") {
      return soql.slice(i + 1) === " LIMIT 1" ? out : undefined;
    } else {
      out += ch;
    }
  }
  return undefined;
}

describe("T8 · SOQL literals and identifiers", () => {
  it.each(HOSTILE_POLICY_NUMBERS.map((v) => [JSON.stringify(v), v] as const))("policy number %s stays ONE string literal that round-trips", (_label, value) => {
    const soql = buildFindOneSoql("InsurancePolicy", ["Id", "Name"], { Name: value });
    const prefix = "SELECT Id, Name FROM InsurancePolicy WHERE Name = ";
    expect(soleLiteralAfter(soql, prefix)).toBe(value);
    expect(soql).not.toContain("\n"); // a literal never spans lines
  });

  it("escapes backslash before quote, so an attacker's backslash cannot un-escape the quote", () => {
    expect(soqlStringLiteral("\\'")).toBe("'\\\\\\''");
  });

  it.each(["Name = 'x' OR Id", "Name--", "Name;DELETE", "Account.Name", "Name)", "", "1Name", "Na me"])("rejects hostile field name %j", (field) => {
    expect(() => buildFindOneSoql("InsurancePolicy", ["Id"], { [field]: "x" })).toThrow(SoqlValidationError);
  });

  it("rejects hostile sObject names, select fields and limits", () => {
    expect(() => assertSoqlIdentifier("Claim WHERE Id != null", "sObject")).toThrow(SoqlValidationError);
    expect(() => buildSoql({ sobject: "Claim", fields: ["Id, (SELECT Id FROM Users)"] })).toThrow(SoqlValidationError);
    expect(() => buildSoql({ sobject: "Claim", fields: ["Id"], limit: 1e9 })).toThrow(SoqlValidationError);
    expect(() => buildSoql({ sobject: "Claim", fields: ["Id"], limit: 1.5 })).toThrow(SoqlValidationError);
  });
});

/* ───────────────────────────── Live adapter, fake transport ───────────────────────────── */

interface Recorded {
  method: string;
  url: URL;
  rawUrl: string;
}

function fakeSalesforce() {
  const requests: Recorded[] = [];
  const json = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    requests.push({ method, url, rawUrl: input });
    if (url.pathname === "/services/oauth2/token") return json(200, { access_token: "tok", instance_url: "https://acme.my.salesforce.com" });
    if (url.pathname.endsWith("/describe")) {
      return json(200, { fields: [{ name: "Id" }, { name: "Name", createable: true, updateable: true }, { name: EXT, createable: true, updateable: true, externalId: true }] });
    }
    if (url.pathname.endsWith("/query")) return json(200, { totalSize: 0, done: true, records: [] });
    if (method === "PATCH") return json(201, { id: "0Zu000000000002AAA", success: true, errors: [], created: true });
    return json(404, [{ message: "not found", errorCode: "NOT_FOUND" }]);
  };
  const client = new SalesforceLiveClient(
    { instanceUrl: "https://acme.my.salesforce.com", clientId: "cid", clientSecret: "secret", apiVersion: "62.0", externalIdField: EXT },
    fetch,
  );
  return { client, requests, rest: () => requests.filter((r) => !r.url.pathname.endsWith("/oauth2/token")) };
}

describe("T8 · live adapter: hostile values never change the query or the request path", () => {
  it("findOne with a hostile policy number sends exactly one escaped literal", async () => {
    const sf = fakeSalesforce();
    for (const value of HOSTILE_POLICY_NUMBERS) {
      await sf.client.findOne("InsurancePolicy", { Name: value });
      const q = sf.rest().at(-1)?.url.searchParams.get("q") ?? "";
      expect(q.startsWith("SELECT Id, Name, ")).toBe(true);
      const where = q.slice(q.indexOf(" WHERE ") + 7);
      expect(soleLiteralAfter(where, "Name = ")).toBe(value);
    }
  });

  it.each([
    ["path traversal", "../../sobjects/User/005000000000001"],
    ["query smuggling", "x?q=SELECT+Id+FROM+User"],
    ["fragment", "x#frag"],
    ["percent-encoded traversal", "%2e%2e%2f%2e%2e%2fUser"],
    ["email-shaped", "mallory+x/y@evil.example"],
  ])("upsert external id with %s stays one path segment on the intended endpoint", async (_label, externalId) => {
    const sf = fakeSalesforce();
    await sf.client.upsertByExternalId("Claim", EXT, externalId, { Name: "CLM-1" });
    const patch = sf.rest().find((r) => r.method === "PATCH");
    expect(patch).toBeDefined();
    if (!patch) return;
    const prefix = `/services/data/v62.0/sobjects/Claim/${EXT}/`;
    expect(patch.url.pathname.startsWith(prefix)).toBe(true);
    const segment = patch.url.pathname.slice(prefix.length);
    expect(segment).not.toContain("/");
    expect(decodeURIComponent(segment)).toBe(externalId);
    expect(patch.url.search).toBe("");
    expect(patch.url.hash).toBe("");
  });

  it("record ids are validated before any request (no path built from a hostile id)", async () => {
    const sf = fakeSalesforce();
    const before = sf.requests.length;
    await expect(sf.client.update("Claim", "0Zu000000000001AAA/../../User", { Name: "x" })).rejects.toThrow(/MALFORMED_ID/);
    // describe may run first (it is cached per sObject); no PATCH is ever sent.
    expect(sf.requests.slice(before).some((r) => r.method === "PATCH")).toBe(false);
  });

  it("hostile sObject names are rejected before any request", async () => {
    const sf = fakeSalesforce();
    await expect(sf.client.findOne("Claim/../User", { Name: "x" })).rejects.toThrow(SoqlValidationError);
    await expect(sf.client.create("Claim?x=1", { Name: "x" })).rejects.toThrow(SoqlValidationError);
    expect(sf.requests).toHaveLength(0);
  });
});

describe("T8 · residual: dot-segment external ids", () => {
  // encodeURIComponent leaves "." and "..", so an external id of exactly ".." would be normalized by the URL parser
  // to the sObject collection path. The adapter does not reject it (hardening note in docs/SAFETY.md). It is not
  // reachable today because every external id the CRM agent builds comes from a claim id, a policy-book number,
  // or a schema-validated email — pinned here so a future change that breaks the argument fails loudly.
  it("no external id the CRM agent can build is a dot segment", () => {
    const claimId = "CLM-2026-000001";
    const ids = [
      FSC_EXTERNAL_IDS.claim(claimId),
      FSC_EXTERNAL_IDS.participant(claimId),
      FSC_EXTERNAL_IDS.account(undefined, claimId),
      ...SAMPLE_POLICIES.flatMap((p) => [FSC_EXTERNAL_IDS.policy(p.policyNumber), FSC_EXTERNAL_IDS.account(p.holderEmail, claimId)]),
    ];
    for (const id of ids) expect([".", ".."]).not.toContain(id.trim());
  });

  it("a claimant email cannot be a dot segment (it is schema-validated before it can become an Account external id)", () => {
    for (const email of ["..", ".", "../..", "a/../b"]) {
      expect(() => parseFnolSubmission({ ...scenarioSubmission("incomplete-renters"), claimantEmail: email }, TEST_NOW)).toThrow();
    }
  });
});
