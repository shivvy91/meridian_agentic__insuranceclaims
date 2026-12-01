/**
 * Route handlers for the cron sweep and ops endpoints. Only the service facade is mocked; the shared
 * http helpers (json / handleError / requireAdmin / readJson) and the ops agent are real.
 */
import { issueAdminSession } from "@/app/api/_lib/http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  slaSweep: vi.fn(),
  runOpsCheck: vi.fn(),
  triggerDeployment: vi.fn(),
  listDeployments: vi.fn(),
}));

vi.mock("@/core/runtime", () => ({
  getMeridian: () => ({ slaSweep: h.slaSweep, runOpsCheck: h.runOpsCheck, triggerDeployment: h.triggerDeployment, listDeployments: h.listDeployments }),
}));

import { GET as cronGET } from "@/app/api/cron/sla-sweep/route";
import { GET as checkGET, POST as checkPOST } from "@/app/api/ops/check/route";
import { POST as deployPOST } from "@/app/api/ops/deploy/route";
import { GET as deploymentsGET } from "@/app/api/ops/deployments/route";
import { loadConfig } from "@/core/config";
import { getDatabase } from "@/core/db";
import { ConflictError, ValidationError } from "@/core/errors";
import type { DeploymentRecord, OpsReport, SlaSweepResult } from "@/core/types";
import { VercelApiError } from "@/integrations/vercel";

const CRON_SECRET = "cron-secret-for-tests";
const ADMIN = "admin-token-for-tests";
const ENV_KEYS = ["CRON_SECRET", "VERCEL_ENV", "MERIDIAN_DEPLOYMENT", "MERIDIAN_ADMIN_TOKEN"] as const;
const saved: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};

const sweep: SlaSweepResult = { asOf: "2026-11-29T13:00:00.000Z", examined: 3, statusLettersSent: [{ claimId: "CLM-2026-000005", communicationId: "com_1" }], breaches: [] };
const report: OpsReport = { id: "ops_000001", at: "2026-11-29T13:00:00.000Z", checks: [{ name: "Audit ledger integrity", status: "pass", detail: "ok" }], summary: "All 1 checks passed.", mode: "mock" };
const deployment: DeploymentRecord = { id: "dpl_mock_1", url: "https://meridian-claims-mock-abc.vercel.app", target: "preview", state: "QUEUED", createdAt: "2026-11-29T13:00:00.000Z", mode: "mock" };

function request(path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Request {
  return new Request(`http://localhost${path}`, init);
}

beforeEach(() => {
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  for (const fn of Object.values(h)) fn.mockReset();
  h.slaSweep.mockResolvedValue(sweep);
  h.runOpsCheck.mockResolvedValue(report);
  h.triggerDeployment.mockResolvedValue(deployment);
  h.listDeployments.mockResolvedValue([deployment]);
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("GET /api/cron/sla-sweep", () => {
  it("runs the sweep for Vercel Cron's bearer token", async () => {
    process.env.CRON_SECRET = CRON_SECRET;
    process.env.VERCEL_ENV = "production";
    const res = await cronGET(request("/api/cron/sla-sweep", { headers: { authorization: `Bearer ${CRON_SECRET}` } }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, result: sweep });
    expect(body.message).toContain("sent 1 status letter(s)");
    expect(h.slaSweep).toHaveBeenCalledTimes(1);
    expect(h.slaSweep).toHaveBeenCalledWith();
  });

  it("rejects a missing or wrong token with 401 without echoing the secret", async () => {
    process.env.CRON_SECRET = CRON_SECRET;
    const missing = await cronGET(request("/api/cron/sla-sweep"));
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({ error: "Unauthorized", reason: "missing_authorization" });

    const wrong = await cronGET(request("/api/cron/sla-sweep", { headers: { authorization: "Bearer nope" } }));
    expect(wrong.status).toBe(401);
    const text = await wrong.text();
    expect(text).toContain("invalid_authorization");
    expect(text).not.toContain(CRON_SECRET);
    expect(h.slaSweep).not.toHaveBeenCalled();
  });

  it("without CRON_SECRET: refuses in production, allows outside production", async () => {
    process.env.VERCEL_ENV = "production";
    const prod = await cronGET(request("/api/cron/sla-sweep"));
    expect(prod.status).toBe(401);
    expect(await prod.json()).toMatchObject({ reason: "cron_secret_not_configured" });

    process.env.VERCEL_ENV = "preview";
    expect((await cronGET(request("/api/cron/sla-sweep"))).status).toBe(200);
    delete process.env.VERCEL_ENV;
    expect((await cronGET(request("/api/cron/sla-sweep"))).status).toBe(200);
    expect(h.slaSweep).toHaveBeenCalledTimes(2);
  });

  it("maps service errors through handleError", async () => {
    h.slaSweep.mockRejectedValue(new ValidationError("asOf must be a valid date"));
    const res = await cronGET(request("/api/cron/sla-sweep"));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "asOf must be a valid date" });
  });
});

describe("/api/ops/check", () => {
  it("GET returns the latest stored report without running a new one", async () => {
    const stored: OpsReport = { ...report, id: "ops_000042", summary: "stored" };
    const col = getDatabase(loadConfig().dataDir).collection<OpsReport>("ops_reports");
    await col.upsert(stored);
    try {
      const res = await checkGET(request("/api/ops/check"));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ report: stored, fresh: false });
      expect(h.runOpsCheck).not.toHaveBeenCalled();
    } finally {
      await col.delete(stored.id);
    }
  });

  it("GET runs a first check when none is stored (outside production)", async () => {
    const res = await checkGET(request("/api/ops/check"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ report, fresh: true });
    expect(h.runOpsCheck).toHaveBeenCalledTimes(1);
    // A preview deployment is not the public showcase (the runner is mocked, so nothing was stored).
    process.env.VERCEL_ENV = "preview";
    expect(await (await checkGET(request("/api/ops/check"))).json()).toEqual({ report, fresh: true });
    expect(h.runOpsCheck).toHaveBeenCalledTimes(2);
  });

  it("GET on a production deployment never runs a check: with none stored it answers report null", async () => {
    // An anonymous read must not store a report or append an ops.check event to the read-only showcase.
    process.env.VERCEL_ENV = "production";
    const vercel = await checkGET(request("/api/ops/check"));
    expect(vercel.status).toBe(200);
    expect(await vercel.json()).toEqual({ report: null, fresh: false });

    delete process.env.VERCEL_ENV;
    process.env.MERIDIAN_DEPLOYMENT = "production";
    expect(await (await checkGET(request("/api/ops/check"))).json()).toEqual({ report: null, fresh: false });
    expect(h.runOpsCheck).not.toHaveBeenCalled();

    // A stored report is still served, and running one stays behind the admin guard.
    const stored: OpsReport = { ...report, id: "ops_000043", summary: "stored" };
    const col = getDatabase(loadConfig().dataDir).collection<OpsReport>("ops_reports");
    await col.upsert(stored);
    try {
      expect(await (await checkGET(request("/api/ops/check"))).json()).toEqual({ report: stored, fresh: false });
    } finally {
      await col.delete(stored.id);
    }
    expect((await checkGET(request("/api/ops/check?fresh=1"))).status).toBe(503);
    expect(h.runOpsCheck).not.toHaveBeenCalled();
  });

  it("POST and GET ?fresh=1 run a new check and are admin-guarded when a token is configured", async () => {
    process.env.MERIDIAN_ADMIN_TOKEN = ADMIN;
    expect((await checkPOST(request("/api/ops/check", { method: "POST" }))).status).toBe(401);
    expect((await checkGET(request("/api/ops/check?fresh=1"))).status).toBe(401);
    expect(h.runOpsCheck).not.toHaveBeenCalled();

    const post = await checkPOST(request("/api/ops/check", { method: "POST", headers: { authorization: `Bearer ${ADMIN}` } }));
    expect(post.status).toBe(201);
    expect(await post.json()).toEqual({ report, fresh: true });
    const fresh = await checkGET(request("/api/ops/check?fresh=1", { headers: { cookie: `meridian_admin=${issueAdminSession(ADMIN, 3600)}` } }));
    expect(fresh.status).toBe(200);
    expect(h.runOpsCheck).toHaveBeenCalledTimes(2);
  });
});

describe("POST /api/ops/deploy", () => {
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    deployPOST(request("/api/ops/deploy", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) }));

  it("validates { target, reason } and triggers the deployment (202)", async () => {
    const res = await post({ target: "preview", reason: "  demo the review queue  " });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ deployment, message: "Preview deployment dpl_mock_1 queued (simulated)." });
    expect(h.triggerDeployment).toHaveBeenCalledWith("preview", "demo the review queue");
  });

  it("rejects bad bodies with 400 and field issues", async () => {
    const res = await post({ target: "staging", reason: "" });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { issues: { path: string }[] };
    expect(body.issues.map((i) => i.path).sort()).toEqual(["reason", "target"]);
    expect((await post("{not json")).status).toBe(400);
    expect(h.triggerDeployment).not.toHaveBeenCalled();
  });

  it("requires the admin token when configured", async () => {
    process.env.MERIDIAN_ADMIN_TOKEN = ADMIN;
    expect((await post({ target: "preview", reason: "x" })).status).toBe(401);
    expect((await post({ target: "preview", reason: "x" }, { authorization: "Bearer wrong" })).status).toBe(401);
    expect((await post({ target: "preview", reason: "x" }, { authorization: `Bearer ${ADMIN}` })).status).toBe(202);
    expect(h.triggerDeployment).toHaveBeenCalledTimes(1);
  });

  it("maps the production gate to 409 and Vercel API errors to 502 with the safe message", async () => {
    h.triggerDeployment.mockRejectedValueOnce(new ConflictError("Production deploy blocked: ops check ops_000003 has 1 failing check"));
    const gated = await post({ target: "production", reason: "release" });
    expect(gated.status).toBe(409);
    expect(await gated.json()).toMatchObject({ error: expect.stringContaining("Production deploy blocked") });

    h.triggerDeployment.mockRejectedValueOnce(new VercelApiError("Vercel API POST /v13/deployments failed (403 forbidden): Not authorized.", 403, "forbidden"));
    const upstream = await post({ target: "preview", reason: "x" });
    expect(upstream.status).toBe(502);
    expect(await upstream.json()).toEqual({ error: "Vercel API POST /v13/deployments failed (403 forbidden): Not authorized.", code: "vercel_api_error" });
  });
});

describe("GET /api/ops/deployments", () => {
  it("returns the deployments list", async () => {
    const res = await deploymentsGET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deployments: [deployment] });
  });
});
