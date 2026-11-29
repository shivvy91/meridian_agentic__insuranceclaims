/**
 * Integration wiring. Each factory returns a LIVE adapter when config.<x>.live is true, else a MOCK.
 * Factory signatures are a cross-module contract: (config: AppConfig, db: Database) => Adapter.
 */
import type { AppConfig } from "@/core/config";
import type { Database } from "@/core/db";
import type { Integrations } from "@/core/integrations";
import { createEmailSender } from "./email";
import { createCrmClient } from "./salesforce";
import { createPaymentRail } from "./stripe";
import { createDeployClient } from "./vercel";

export function createIntegrations(config: AppConfig, db: Database): Integrations {
  return {
    payments: createPaymentRail(config, db),
    crm: createCrmClient(config, db),
    email: createEmailSender(config, db),
    deploy: createDeployClient(config, db),
  };
}
