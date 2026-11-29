import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, type AppConfig } from "@/core/config";
import { getDatabase, type Database } from "@/core/db";
import { NotFoundError } from "@/core/errors";
import {
  buildCreateBody,
  createDeployClient,
  createLiveDeployClient,
  createMockDeployClient,
  mapReadyState,
  parseGitRepo,
  VercelApiError,
  VercelConfigError,
  type FetchLike,
} from "@/integrations/vercel";

const TOKEN = "tok_super_secret_value_123";
const T0 = new Date("2026-11-01T12:00:00.000Z");

function freshDb(): Database {
  return getDatabase(mkdtempSync(join(tmpdir(), "meridian-vercel-test-")));
}

function configWith(vercel: Partial<AppConfig["vercel"]> = {}): AppConfig {
  const base = loadConfig();
  return { ...base, vercel: { ...base.vercel, ...vercel } };
}

const liveConfig = (overrides: Partial<AppConfig["vercel"]> = {}) =>
  configWith({ live: true, token: TOKEN, projectId: "prj_123", projectName: "meridian-claims", teamId: "team_abc", gitRepo: "acme/meridian-claims", gitRef: "main", ...overrides });

interface RecordedCall {
  url: URL;
  method: string;
  headers: Headers;
  body: unknown;
}

type FakeResponse = { status?: number; body?: unknown; text?: string } | Error;

function fakeFetch(...responses: FakeResponse[]): { fetch: FetchLike; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const queue = [...responses];
  const fetch: FetchLike = async (input, init = {}) => {
    calls.push({
      url: new URL(input),
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const next = queue.shift() ?? { status: 500, body: { error: { code: "unexpected", message: "no scripted response" } } };
    if (next instanceof Error) throw next;
    return new Response(next.text ?? JSON.stringify(next.body ?? {}), { status: next.status ?? 200, headers: { "content-type": "application/json" } });
  };
  return { fetch, calls };
}

describe("mock deploy client", () => {
  it("creates an obviously-mock QUEUED deployment and advances QUEUED → BUILDING → READY across polls", async () => {
    const db = freshDb();
    let now = T0;
    const client = createMockDeployClient(configWith(), db, { now: () => now });
    expect(client.mode).toBe("mock");

    const created = await client.createDeployment({ target: "preview", reason: "demo build" });
    expect(created).toMatchObject({ target: "preview", state: "QUEUED", mode: "mock", ref: "main", createdAt: T0.toISOString() });
    expect(created.id).toMatch(/^dpl_mock_[0-9a-f]{20}$/);
    expect(created.url).toMatch(/^https:\/\/meridian-claims-mock-[0-9a-f]{9}\.vercel\.app$/);
    expect(created.readyAt).toBeUndefined();
    expect(created.inspectorUrl).toBeUndefined();

    expect((await client.getDeployment(created.id)).state).toBe("BUILDING");
    now = new Date(T0.getTime() + 90_000);
    const ready = await client.getDeployment(created.id);
    expect(ready).toMatchObject({ state: "READY", readyAt: now.toISOString() });
    now = new Date(T0.getTime() + 999_000);
    expect(await client.getDeployment(created.id)).toEqual(ready); // terminal: no further changes
  });

  it("persists deployments in the `deployments` collection (visible to a new client on the same db)", async () => {
    const db = freshDb();
    const first = createMockDeployClient(configWith(), db, { now: () => T0 });
    const created = await first.createDeployment({ target: "production", reason: "release", ref: "release/1.2" });
    await first.getDeployment(created.id);

    const second = createMockDeployClient(configWith(), db);
    const [listed] = await second.listDeployments();
    expect(listed).toMatchObject({ id: created.id, state: "BUILDING", target: "production", ref: "release/1.2" });
    expect(await db.collection("deployments").size()).toBe(1);
  });

  it("lists newest first, honours the limit, and never advances state when listing", async () => {
    const client = createMockDeployClient(configWith(), freshDb(), { now: () => T0 });
    const a = await client.createDeployment({ target: "preview", reason: "a" });
    const b = await client.createDeployment({ target: "preview", reason: "b" });
    const c = await client.createDeployment({ target: "preview", reason: "c" });
    expect(new Set([a.id, b.id, c.id]).size).toBe(3);
    expect((await client.listDeployments()).map((d) => d.id)).toEqual([c.id, b.id, a.id]);
    expect((await client.listDeployments(2)).map((d) => d.id)).toEqual([c.id, b.id]);
    expect((await client.listDeployments()).every((d) => d.state === "QUEUED")).toBe(true);
  });

  it('ends in ERROR (no readyAt) when the reason carries the "+fail" hook', async () => {
    const client = createMockDeployClient(configWith(), freshDb());
    const created = await client.createDeployment({ target: "preview", reason: "exercise failure +fail" });
    await client.getDeployment(created.id);
    const failed = await client.getDeployment(created.id);
    expect(failed.state).toBe("ERROR");
    expect(failed.readyAt).toBeUndefined();
  });

  it("uses the configured project name in the URL and rejects unknown ids", async () => {
    const client = createMockDeployClient(configWith({ projectName: "Acme Claims POC" }), freshDb());
    const created = await client.createDeployment({ target: "preview", reason: "x" });
    expect(created.url).toMatch(/^https:\/\/acme-claims-poc-mock-[0-9a-f]{9}\.vercel\.app$/);
    await expect(client.getDeployment("dpl_missing")).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("createDeployClient factory", () => {
  it("returns the mock unless config.vercel.live, and the live client when live", () => {
    expect(createDeployClient(configWith(), freshDb()).mode).toBe("mock");
    expect(createDeployClient(liveConfig(), freshDb()).mode).toBe("live");
  });
});

describe("live deploy client", () => {
  it("creates a preview deployment: POST /v13/deployments?teamId=, bearer auth, git source body, no target", async () => {
    const { fetch, calls } = fakeFetch({
      body: {
        id: "dpl_abc",
        url: "meridian-claims-abc123.vercel.app",
        readyState: "INITIALIZING",
        createdAt: 1_793_000_000_000,
        target: null,
        inspectorUrl: "https://vercel.com/acme/meridian-claims/abc",
        meta: { githubCommitRef: "main" },
      },
    });
    const client = createLiveDeployClient(liveConfig(), { fetch });
    const record = await client.createDeployment({ target: "preview", reason: "preview for PR 12" });

    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call.method).toBe("POST");
    expect(`${call.url.origin}${call.url.pathname}`).toBe("https://api.vercel.com/v13/deployments");
    expect(call.url.searchParams.get("teamId")).toBe("team_abc");
    expect(call.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(call.headers.get("content-type")).toBe("application/json");
    expect(call.body).toEqual({
      name: "meridian-claims",
      project: "prj_123",
      gitSource: { type: "github", org: "acme", repo: "meridian-claims", ref: "main" },
      meta: { meridianTrigger: "ops-agent", meridianReason: "preview for PR 12" },
    });
    expect(record).toEqual({
      id: "dpl_abc",
      url: "https://meridian-claims-abc123.vercel.app",
      target: "preview",
      state: "QUEUED",
      createdAt: new Date(1_793_000_000_000).toISOString(),
      mode: "live",
      ref: "main",
      inspectorUrl: "https://vercel.com/acme/meridian-claims/abc",
    });
  });

  it('sends target "production" for production and omits teamId when no team is configured', async () => {
    const { fetch, calls } = fakeFetch({ body: { id: "dpl_prod", url: "x.vercel.app", readyState: "QUEUED", createdAt: 1, target: "production" } });
    const client = createLiveDeployClient(liveConfig({ teamId: undefined, projectId: undefined }), { fetch });
    const record = await client.createDeployment({ target: "production", reason: "release", ref: "v1.4.0" });
    const [call] = calls;
    expect(call.url.search).toBe("");
    expect(call.body).toMatchObject({ name: "meridian-claims", target: "production", gitSource: { type: "github", org: "acme", repo: "meridian-claims", ref: "v1.4.0" } });
    expect(call.body).not.toHaveProperty("project");
    expect(record).toMatchObject({ target: "production", state: "QUEUED", ref: "v1.4.0" });
  });

  it("gets a deployment by id (URL-encoded) and maps READY + ready timestamp", async () => {
    const { fetch, calls } = fakeFetch({ body: { id: "dpl_1", url: "a.vercel.app", readyState: "READY", createdAt: 1_000, ready: 61_000, target: "production" } });
    const record = await createLiveDeployClient(liveConfig(), { fetch }).getDeployment("dpl/1?x");
    expect(calls[0].method).toBe("GET");
    expect(calls[0].url.pathname).toBe("/v13/deployments/dpl%2F1%3Fx");
    expect(calls[0].url.searchParams.get("teamId")).toBe("team_abc");
    expect(record).toMatchObject({ state: "READY", readyAt: new Date(61_000).toISOString(), target: "production", mode: "live" });
  });

  it("lists via GET /v6/deployments?projectId=&limit= (v6 uid/created/state shape), skipping malformed items", async () => {
    const { fetch, calls } = fakeFetch({
      body: {
        deployments: [
          { uid: "dpl_new", url: "n.vercel.app", state: "BUILDING", created: 2_000, target: null, meta: { githubCommitRef: "feat/x" } },
          { url: "no-id.vercel.app", state: "READY" },
          { uid: "dpl_old", url: "o.vercel.app", readyState: "CANCELED", createdAt: 1_000, target: "production" },
        ],
        pagination: { count: 3 },
      },
    });
    const list = await createLiveDeployClient(liveConfig(), { fetch }).listDeployments(5);
    expect(calls[0].url.pathname).toBe("/v6/deployments");
    expect(Object.fromEntries(calls[0].url.searchParams)).toEqual({ projectId: "prj_123", limit: "5", teamId: "team_abc" });
    expect(list.map((d) => [d.id, d.state, d.target, d.ref])).toEqual([
      ["dpl_new", "BUILDING", "preview", "feat/x"],
      ["dpl_old", "CANCELED", "production", undefined],
    ]);
  });

  it("scopes the listing by project name when no project id is configured, and clamps the limit", async () => {
    const { fetch, calls } = fakeFetch({ body: { deployments: [] } });
    await createLiveDeployClient(liveConfig({ projectId: undefined, teamId: undefined }), { fetch }).listDeployments(500);
    expect(Object.fromEntries(calls[0].url.searchParams)).toEqual({ app: "meridian-claims", limit: "100" });
  });

  it("maps Vercel error bodies to VercelApiError with status, code and a hint — never the token", async () => {
    const { fetch } = fakeFetch({ status: 403, body: { error: { code: "forbidden", message: `Not authorized for token ${TOKEN}` } } });
    const err = await createLiveDeployClient(liveConfig(), { fetch })
      .createDeployment({ target: "preview", reason: "x" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VercelApiError);
    const apiErr = err as VercelApiError;
    expect(apiErr.status).toBe(403);
    expect(apiErr.code).toBe("forbidden");
    expect(apiErr.message).toContain("POST /v13/deployments failed (403 forbidden)");
    expect(apiErr.message).toContain("VERCEL_TOKEN");
    expect(apiErr.message).toContain("[redacted]");
    expect(apiErr.message).not.toContain(TOKEN);
  });

  it("maps 404 on getDeployment to NotFoundError, and non-JSON error bodies to the HTTP status", async () => {
    const notFound = fakeFetch({ status: 404, body: { error: { code: "not_found", message: "Deployment not found" } } });
    await expect(createLiveDeployClient(liveConfig(), { fetch: notFound.fetch }).getDeployment("dpl_gone")).rejects.toBeInstanceOf(NotFoundError);

    const gateway = fakeFetch({ status: 502, text: "<html>bad gateway</html>" });
    await expect(createLiveDeployClient(liveConfig(), { fetch: gateway.fetch }).listDeployments()).rejects.toThrow(/GET \/v6\/deployments failed \(502\): HTTP 502/);
  });

  it("wraps transport failures without leaking request details", async () => {
    const { fetch } = fakeFetch(new TypeError(`connect ECONNREFUSED (Authorization: Bearer ${TOKEN})`));
    const err = (await createLiveDeployClient(liveConfig(), { fetch })
      .listDeployments()
      .catch((e: unknown) => e)) as VercelApiError;
    expect(err).toBeInstanceOf(VercelApiError);
    expect(err.status).toBe(0);
    expect(err.message).toBe("Vercel API GET /v6/deployments failed: network error");
  });

  it("refuses to deploy without VERCEL_GIT_REPO (before any request) and to build without a token", async () => {
    const { fetch, calls } = fakeFetch();
    await expect(createLiveDeployClient(liveConfig({ gitRepo: undefined }), { fetch }).createDeployment({ target: "preview", reason: "x" })).rejects.toBeInstanceOf(VercelConfigError);
    expect(calls).toHaveLength(0);
    expect(() => createLiveDeployClient(liveConfig({ token: undefined }))).toThrow(VercelConfigError);
  });

  it("rejects a 2xx payload without a deployment id", async () => {
    const { fetch } = fakeFetch({ body: { url: "x.vercel.app" } });
    await expect(createLiveDeployClient(liveConfig(), { fetch }).getDeployment("dpl_1")).rejects.toThrow(/without an id/);
  });
});

describe("pure helpers", () => {
  it("maps Vercel readyState values (INITIALIZING and unknown → QUEUED)", () => {
    expect(["QUEUED", "INITIALIZING", "BUILDING", "READY", "ERROR", "CANCELED", "cancelled", "SOMETHING_NEW", undefined, 42].map(mapReadyState)).toEqual([
      "QUEUED",
      "QUEUED",
      "BUILDING",
      "READY",
      "ERROR",
      "CANCELED",
      "CANCELED",
      "QUEUED",
      "QUEUED",
      "QUEUED",
    ]);
  });

  it("parses owner/repo from common forms and rejects junk", () => {
    expect(parseGitRepo("acme/meridian-claims")).toEqual({ org: "acme", repo: "meridian-claims" });
    expect(parseGitRepo("https://github.com/acme/meridian-claims.git")).toEqual({ org: "acme", repo: "meridian-claims" });
    expect(parseGitRepo("github.com/acme/repo/")).toEqual({ org: "acme", repo: "repo" });
    expect(parseGitRepo("acme")).toBeUndefined();
    expect(parseGitRepo("acme/repo/extra")).toBeUndefined();
    expect(parseGitRepo("acme/re po")).toBeUndefined();
    expect(parseGitRepo(undefined)).toBeUndefined();
  });

  it("truncates the deploy reason in deployment meta", () => {
    const body = buildCreateBody({ projectName: "p", gitRepo: "o/r", gitRef: "main" }, { target: "preview", reason: "r".repeat(1000) });
    expect((body.meta as { meridianReason: string }).meridianReason).toHaveLength(200);
  });
});
