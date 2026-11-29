/**
 * Vercel deploy client factory: LIVE (Vercel REST API) when `config.vercel.live` — i.e. VERCEL_TOKEN is set
 * AND "vercel" is listed in MERIDIAN_LIVE_INTEGRATIONS — otherwise the in-process MOCK.
 */
import type { AppConfig } from "@/core/config";
import type { Database } from "@/core/db";
import type { DeployClient } from "@/core/integrations";
import { createLiveDeployClient } from "./live";
import { createMockDeployClient } from "./mock";

export function createDeployClient(config: AppConfig, db: Database): DeployClient {
  return config.vercel.live ? createLiveDeployClient(config) : createMockDeployClient(config, db);
}

export {
  createLiveDeployClient,
  mapReadyState,
  parseGitRepo,
  toDeploymentRecord,
  buildCreateBody,
  isVercelError,
  VercelApiError,
  VercelConfigError,
  VERCEL_API_BASE,
} from "./live";
export type { FetchLike, LiveDeployOptions } from "./live";
export { createMockDeployClient, MOCK_FAILURE_TOKEN } from "./mock";
export type { MockDeployOptions } from "./mock";
