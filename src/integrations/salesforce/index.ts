/**
 * Salesforce Financial Services Cloud (insurance) integration: mock org by default, live REST adapter when
 * `config.salesforce.live` (credentials present AND "salesforce" listed in MERIDIAN_LIVE_INTEGRATIONS).
 */
import type { AppConfig } from "@/core/config";
import type { Database } from "@/core/db";
import type { CrmClient } from "@/core/integrations";
import { SalesforceLiveClient } from "./live";
import { MockFscOrg } from "./mock";

export function createCrmClient(config: AppConfig, db: Database): CrmClient {
  const sf = config.salesforce;
  if (sf.live) {
    if (!sf.instanceUrl || !sf.clientId || !sf.clientSecret) {
      throw new Error("Salesforce live mode needs SALESFORCE_INSTANCE_URL, SALESFORCE_CLIENT_ID and SALESFORCE_CLIENT_SECRET");
    }
    return new SalesforceLiveClient({
      instanceUrl: sf.instanceUrl,
      clientId: sf.clientId,
      clientSecret: sf.clientSecret,
      apiVersion: sf.apiVersion,
      externalIdField: sf.externalIdField,
    });
  }
  return new MockFscOrg(db, { externalIdField: sf.externalIdField });
}

export { SalesforceApiError, formatSalesforceErrors, parseSalesforceErrors, type SalesforceErrorItem } from "./errors";
export * from "./field-map";
export { SalesforceLiveClient, normalizeApiVersion, normalizeInstanceUrl, type FetchLike, type SalesforceLiveOptions } from "./live";
export { MOCK_KEY_PREFIXES, MockFscOrg, caseSafeSuffix, mockRecordId, type MockFscOrgOptions } from "./mock";
export { SoqlValidationError, assertSoqlIdentifier, buildFindOneSoql, buildSoql, isSoqlIdentifier, soqlStringLiteral } from "./soql";
