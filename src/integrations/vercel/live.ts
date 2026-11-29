/**
 * Live Vercel deploy client (REST API, https://api.vercel.com).
 *
 *   createDeployment → POST /v13/deployments            (git-sourced deployment of VERCEL_GIT_REPO@ref)
 *   getDeployment    → GET  /v13/deployments/{id}
 *   listDeployments  → GET  /v6/deployments?projectId=&limit=
 * Every request carries `teamId` when VERCEL_TEAM_ID is set and `Authorization: Bearer <VERCEL_TOKEN>`.
 * The token is never logged, never put in error messages, and redacted from any echoed API text.
 *
 * Preview vs production: Vercel's create endpoint treats an omitted `target` as a preview deployment and
 * documents `target` values as "production", "staging" or a custom-environment id — so `target` is sent
 * only for production (sending "preview" could be read as a custom environment id).
 */
import type { AppConfig } from "@/core/config";
import { NotFoundError } from "@/core/errors";
import type { DeployClient, DeployRequest } from "@/core/integrations";
import type { DeploymentRecord } from "@/core/types";
import { clampLimit } from "./mock";

export const VERCEL_API_BASE = "https://api.vercel.com";
const DEFAULT_TIMEOUT_MS = 15_000;
/** Vercel caps deployment meta values; keep well inside the limit. */
const MAX_META_VALUE = 200;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface LiveDeployOptions {
  /** Injected for tests; defaults to global fetch. */
  fetch?: FetchLike;
  baseUrl?: string;
  timeoutMs?: number;
  /** Fallback clock for responses that omit createdAt. */
  now?: () => Date;
}

/** A non-2xx response or transport failure from the Vercel API. Message is safe to surface (no token). */
export class VercelApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "VercelApiError";
    this.status = status;
    this.code = code;
  }
}

/** The live client is missing configuration it needs for an operation (message names the env var). */
export class VercelConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VercelConfigError";
  }
}

/** True for errors whose messages are safe to return to API callers (they never contain the token). */
export function isVercelError(err: unknown): err is VercelApiError | VercelConfigError {
  return err instanceof VercelApiError || err instanceof VercelConfigError;
}

/* ───────────────────────────── Pure mapping helpers ───────────────────────────── */

/** Vercel readyState → DeploymentRecord.state. INITIALIZING (and anything unknown) is treated as QUEUED. */
export function mapReadyState(value: unknown): DeploymentRecord["state"] {
  switch (typeof value === "string" ? value.toUpperCase() : "") {
    case "BUILDING":
      return "BUILDING";
    case "READY":
      return "READY";
    case "ERROR":
      return "ERROR";
    case "CANCELED":
    case "CANCELLED":
      return "CANCELED";
    default:
      return "QUEUED"; // QUEUED, INITIALIZING, or an unrecognised value: not terminal, keep polling
  }
}

/** "owner/repo", "https://github.com/owner/repo(.git)" or "github.com/owner/repo" → { org, repo }. */
export function parseGitRepo(value: string | undefined): { org: string; repo: string } | undefined {
  if (!value) return undefined;
  const trimmed = value
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/^github\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(trimmed);
  return match ? { org: match[1], repo: match[2] } : undefined;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

/** Vercel timestamps are epoch milliseconds; accept ISO strings defensively. */
function isoFrom(v: unknown): string | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return new Date(v).toISOString();
  if (typeof v === "string") {
    const ms = Date.parse(v);
    if (!Number.isNaN(ms)) return new Date(ms).toISOString();
  }
  return undefined;
}

function withScheme(url: string | undefined): string {
  if (!url) return "";
  return /^https?:\/\//i.test(url) ? url : `https://${url}`;
}

/** Maps a v13 deployment or a v6 list item (which uses `uid`/`created`/`state`) to a DeploymentRecord. */
export function toDeploymentRecord(payload: unknown, fallback: { ref?: string; now: () => Date }): DeploymentRecord {
  if (!isRecord(payload)) throw new VercelApiError("Vercel API returned an unexpected deployment payload", 502);
  const id = str(payload.id) ?? str(payload.uid);
  if (!id) throw new VercelApiError("Vercel API returned a deployment without an id", 502);
  const state = mapReadyState(payload.readyState ?? payload.state ?? payload.status);
  const meta = isRecord(payload.meta) ? payload.meta : {};
  const gitSource = isRecord(payload.gitSource) ? payload.gitSource : {};
  const record: DeploymentRecord = {
    id,
    url: withScheme(str(payload.url)),
    target: payload.target === "production" ? "production" : "preview",
    state,
    createdAt: isoFrom(payload.createdAt) ?? isoFrom(payload.created) ?? fallback.now().toISOString(),
    mode: "live",
  };
  const readyAt = state === "READY" ? isoFrom(payload.ready) : undefined;
  if (readyAt) record.readyAt = readyAt;
  const ref = str(meta.githubCommitRef) ?? str(gitSource.ref) ?? fallback.ref;
  if (ref) record.ref = ref;
  const inspectorUrl = str(payload.inspectorUrl);
  if (inspectorUrl) record.inspectorUrl = withScheme(inspectorUrl);
  return record;
}

/** Builds the POST /v13/deployments body. Exported for tests and docs. */
export function buildCreateBody(
  settings: { projectName: string; projectId?: string; gitRepo?: string; gitRef: string },
  req: DeployRequest,
): Record<string, unknown> {
  const repo = parseGitRepo(settings.gitRepo);
  if (!repo) {
    throw new VercelConfigError('Live Vercel deployments need VERCEL_GIT_REPO set to "owner/repo" (the GitHub repository connected to the project).');
  }
  return {
    name: settings.projectName,
    ...(settings.projectId ? { project: settings.projectId } : {}),
    ...(req.target === "production" ? { target: "production" } : {}),
    gitSource: { type: "github", org: repo.org, repo: repo.repo, ref: req.ref ?? settings.gitRef },
    meta: { meridianTrigger: "ops-agent", meridianReason: req.reason.slice(0, MAX_META_VALUE) },
  };
}

/* ───────────────────────────── Client ───────────────────────────── */

interface LiveSettings {
  token: string;
  projectName: string;
  projectId?: string;
  teamId?: string;
  gitRepo?: string;
  gitRef: string;
}

class LiveDeployClient implements DeployClient {
  readonly mode = "live" as const;
  private readonly fetchImpl: FetchLike;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly now: () => Date;

  constructor(
    private readonly settings: LiveSettings,
    opts: LiveDeployOptions,
  ) {
    this.fetchImpl = opts.fetch ?? ((input, init) => fetch(input, init));
    this.baseUrl = (opts.baseUrl ?? VERCEL_API_BASE).replace(/\/+$/, "");
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.now = opts.now ?? (() => new Date());
  }

  async createDeployment(req: DeployRequest): Promise<DeploymentRecord> {
    const body = buildCreateBody(this.settings, req);
    const payload = await this.request("POST", "/v13/deployments", {}, body);
    return toDeploymentRecord(payload, { ref: req.ref ?? this.settings.gitRef, now: this.now });
  }

  async getDeployment(id: string): Promise<DeploymentRecord> {
    const payload = await this.request("GET", `/v13/deployments/${encodeURIComponent(id)}`, {}, undefined, `Deployment ${id} not found`);
    return toDeploymentRecord(payload, { now: this.now });
  }

  async listDeployments(limit?: number): Promise<DeploymentRecord[]> {
    const query: Record<string, string> = this.settings.projectId ? { projectId: this.settings.projectId } : { app: this.settings.projectName };
    query.limit = String(clampLimit(limit));
    const payload = await this.request("GET", "/v6/deployments", query);
    const items = isRecord(payload) && Array.isArray(payload.deployments) ? payload.deployments : [];
    const records: DeploymentRecord[] = [];
    for (const item of items) {
      try {
        records.push(toDeploymentRecord(item, { now: this.now }));
      } catch {
        // Skip malformed list entries rather than failing the whole listing.
      }
    }
    return records;
  }

  private async request(
    method: "GET" | "POST",
    path: string,
    query: Record<string, string>,
    body?: unknown,
    notFoundMessage?: string,
  ): Promise<unknown> {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    if (this.settings.teamId) url.searchParams.set("teamId", this.settings.teamId);

    const headers: Record<string, string> = { Authorization: `Bearer ${this.settings.token}`, Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";

    let res: Response;
    try {
      res = await this.fetchImpl(url.toString(), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const reason = err instanceof Error && err.name === "TimeoutError" ? `timed out after ${this.timeoutMs} ms` : "network error";
      throw new VercelApiError(`Vercel API ${method} ${path} failed: ${reason}`, 0);
    }

    const text = await res.text();
    let payload: unknown;
    try {
      payload = text ? JSON.parse(text) : undefined;
    } catch {
      payload = undefined;
    }
    if (res.ok) return payload;
    if (res.status === 404 && notFoundMessage) throw new NotFoundError(notFoundMessage);
    throw this.toApiError(method, path, res.status, payload);
  }

  private toApiError(method: string, path: string, status: number, payload: unknown): VercelApiError {
    const error = isRecord(payload) && isRecord(payload.error) ? payload.error : {};
    const code = str(error.code);
    const message = this.redact(str(error.message) ?? `HTTP ${status}`);
    const hint =
      status === 401 || status === 403
        ? " Check that VERCEL_TOKEN is valid and scoped to the team in VERCEL_TEAM_ID."
        : status === 429
          ? " Rate limited by Vercel; retry later."
          : "";
    return new VercelApiError(`Vercel API ${method} ${path} failed (${status}${code ? ` ${code}` : ""}): ${message}.${hint}`, status, code);
  }

  /** Defence in depth: never echo the bearer token, even if an upstream message contains it. */
  private redact(text: string): string {
    return this.settings.token ? text.split(this.settings.token).join("[redacted]") : text;
  }
}

export function createLiveDeployClient(config: AppConfig, opts: LiveDeployOptions = {}): DeployClient {
  const { token, projectName, projectId, teamId, gitRepo, gitRef } = config.vercel;
  if (!token) throw new VercelConfigError("Live Vercel client requires VERCEL_TOKEN.");
  return new LiveDeployClient({ token, projectName: projectName ?? "meridian-claims", projectId, teamId, gitRepo, gitRef }, opts);
}
