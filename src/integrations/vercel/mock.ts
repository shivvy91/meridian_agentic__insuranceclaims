/**
 * Mock Vercel deploy client — an in-process stand-in for the Vercel deployments API.
 *
 * Deployments persist in the `deployments` collection and advance one state per `getDeployment` call:
 *   QUEUED → BUILDING → READY   (or → ERROR when the reason contains "+fail", a deterministic failure hook
 *                                mirroring the Stripe mock's "+fail" convention)
 * URLs are deliberately marked as mock (`<project>-mock-<hash>.vercel.app`) and carry no inspector link,
 * so nobody mistakes a simulated deployment for a real one.
 */
import { createHash } from "node:crypto";
import type { AppConfig } from "@/core/config";
import type { Database } from "@/core/db";
import { NotFoundError, ValidationError } from "@/core/errors";
import type { DeployClient, DeployRequest } from "@/core/integrations";
import type { DeploymentRecord } from "@/core/types";

export const MOCK_FAILURE_TOKEN = "+fail";
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;

/** What the mock stores: the public record plus the bookkeeping needed to simulate the lifecycle. */
interface StoredMockDeployment extends DeploymentRecord {
  seq: number;
  reason: string;
  outcome: "READY" | "ERROR";
}

export interface MockDeployOptions {
  /** Clock for createdAt/readyAt (defaults to wall time). */
  now?: () => Date;
}

export function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIST_LIMIT;
  return Math.min(MAX_LIST_LIMIT, Math.max(1, Math.trunc(limit)));
}

/** DNS-label-safe project slug for mock URLs. */
export function projectSlug(name: string | undefined): string {
  const slug = (name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug || "meridian-claims";
}

function toPublic(stored: StoredMockDeployment): DeploymentRecord {
  const record: DeploymentRecord = {
    id: stored.id,
    url: stored.url,
    target: stored.target,
    state: stored.state,
    createdAt: stored.createdAt,
    mode: "mock",
  };
  if (stored.readyAt) record.readyAt = stored.readyAt;
  if (stored.ref) record.ref = stored.ref;
  return record;
}

/** One lifecycle transition per poll; terminal states never change. */
function nextState(stored: StoredMockDeployment): DeploymentRecord["state"] {
  if (stored.state === "QUEUED") return "BUILDING";
  if (stored.state === "BUILDING") return stored.outcome;
  return stored.state;
}

class MockDeployClient implements DeployClient {
  readonly mode = "mock" as const;

  constructor(
    private readonly config: AppConfig,
    private readonly db: Database,
    private readonly now: () => Date,
  ) {}

  private get col() {
    return this.db.collection<StoredMockDeployment>("deployments");
  }

  async createDeployment(req: DeployRequest): Promise<DeploymentRecord> {
    if (req.target !== "preview" && req.target !== "production") {
      throw new ValidationError('target must be "preview" or "production"', [{ path: "target", message: "invalid" }]);
    }
    const seq = await this.db.nextSequence("mock_deployment");
    const createdAt = this.now().toISOString();
    const ref = req.ref ?? this.config.vercel.gitRef;
    const project = projectSlug(this.config.vercel.projectName);
    const hash = createHash("sha256").update(`${project}:${seq}:${createdAt}:${req.target}:${ref}`).digest("hex");
    const stored: StoredMockDeployment = {
      id: `dpl_mock_${hash.slice(0, 20)}`,
      url: `https://${project}-mock-${hash.slice(0, 9)}.vercel.app`,
      target: req.target,
      state: "QUEUED",
      createdAt,
      mode: "mock",
      ref,
      seq,
      reason: req.reason,
      outcome: req.reason.includes(MOCK_FAILURE_TOKEN) ? "ERROR" : "READY",
    };
    await this.col.upsert(stored);
    return toPublic(stored);
  }

  async getDeployment(id: string): Promise<DeploymentRecord> {
    const stored = await this.col.get(id);
    if (!stored) throw new NotFoundError(`Deployment ${id} not found`);
    const state = nextState(stored);
    if (state !== stored.state) {
      stored.state = state;
      if (state === "READY") stored.readyAt = this.now().toISOString();
      await this.col.upsert(stored);
    }
    return toPublic(stored);
  }

  /** Newest first. Listing never advances the lifecycle (only polling does). */
  async listDeployments(limit?: number): Promise<DeploymentRecord[]> {
    const all = await this.col.list();
    return all
      .sort((a, b) => b.seq - a.seq)
      .slice(0, clampLimit(limit))
      .map(toPublic);
  }
}

export function createMockDeployClient(config: AppConfig, db: Database, opts: MockDeployOptions = {}): DeployClient {
  const source = opts.now ?? (() => new Date());
  return new MockDeployClient(config, db, () => new Date(source().getTime()));
}
