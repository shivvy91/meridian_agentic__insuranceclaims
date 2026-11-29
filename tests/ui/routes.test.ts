/**
 * Route-handler tests with the service facade mocked: request validation, status mapping, admin guard,
 * and the shape of what reaches MeridianService. (The real runtime is exercised by tests/e2e.)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConflictError, NotFoundError, ValidationError } from "@/core/errors";
import { makeClaimFixture } from "./fixtures";

const service = {
  submitClaim: vi.fn(),
  getClaim: vi.fn(),
  advance: vi.fn(),
  recordHumanReview: vi.fn(),
  listClaims: vi.fn(),
  reviewQueue: vi.fn(),
  listAudit: vi.fn(),
  verifyLedger: vi.fn(),
  getCharter: vi.fn(),
  listAmendments: vi.fn(),
  resolveAmendment: vi.fn(),
  listCalibrations: vi.fn(),
  listCommunications: vi.fn(),
  integrationStatus: vi.fn(),
  metrics: vi.fn(),
  slaSweep: vi.fn(),
  seedDemo: vi.fn(),
  reset: vi.fn(),
  /* Process insights (route tests for these live under tests/insights with their own mock) */
  listCharterVersions: vi.fn(),
  getCharterVersion: vi.fn(),
  routingInForce: vi.fn(),
  cohortStatus: vi.fn(),
  seedCohort: vi.fn(),
  runProvingRun: vi.fn(),
  listProvingRuns: vi.fn(),
  proposeThresholdAmendment: vi.fn(),
  recordDossierPublished: vi.fn(),
  /* Sourcebook */
  listSources: vi.fn(),
  addSource: vi.fn(),
  loadSampleSources: vi.fn(),
  draftFromSource: vi.fn(),
  listDraftingRuns: vi.fn(),
  fileFinding: vi.fn(),
};

vi.mock("@/core/runtime", () => ({ getMeridian: () => service }));
vi.mock("@/agents/compliance", () => ({
  buildAuditPack: (claim: { id: string }, events: unknown[], verification: { ok: boolean }) => ({ claimId: claim.id, events: events.length, chainOk: verification.ok }),
}));

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const req = (url: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
  new Request(`http://localhost${url}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    body: init.body === undefined ? undefined : typeof init.body === "string" ? init.body : JSON.stringify(init.body),
    headers: { "content-type": "application/json", ...init.headers },
  });
const read = async (res: Response) => (await res.json()) as Record<string, unknown>;

beforeEach(() => {
  for (const fn of Object.values(service)) fn.mockReset();
  // Read-style insight methods answer "nothing stored", as on an empty store, so an existing route that starts
  // reading them does not break the tests in this file.
  service.cohortStatus.mockResolvedValue({ loaded: false });
  service.listProvingRuns.mockResolvedValue([]);
  service.listCharterVersions.mockResolvedValue([]);
  service.listSources.mockResolvedValue([]);
  service.listDraftingRuns.mockResolvedValue([]);
  delete process.env.MERIDIAN_ADMIN_TOKEN;
});
afterEach(() => {
  delete process.env.MERIDIAN_ADMIN_TOKEN;
});

describe("/api/claims", () => {
  it("POST validates the FNOL, defaults receivedAt, and submits with autoAdvance", async () => {
    const { POST } = await import("@/app/api/claims/route");
    service.submitClaim.mockResolvedValue(makeClaimFixture());
    const before = Date.now();
    const res = await POST(req("/api/claims", { body: { narrative: "Hail damage", policyNumber: "AUTO-KY-410552", estimatedLossCents: 640_000 } }));
    expect(res.status).toBe(201);
    const b = await read(res);
    expect(b.message).toMatch(/CLM-2026-000001 received/);
    const [submission, opts] = service.submitClaim.mock.calls[0];
    expect(submission).toMatchObject({ channel: "web", narrative: "Hail damage", policyNumber: "AUTO-KY-410552", estimatedLossCents: 640_000, attachments: [] });
    expect(new Date(submission.receivedAt).getTime()).toBeGreaterThanOrEqual(before - 1);
    expect(opts).toEqual({ autoAdvance: true });
  });

  it("POST honours ?autoAdvance=false", async () => {
    const { POST } = await import("@/app/api/claims/route");
    service.submitClaim.mockResolvedValue(makeClaimFixture({ status: "received" }));
    await POST(req("/api/claims?autoAdvance=false", { body: { narrative: "x" } }));
    expect(service.submitClaim.mock.calls[0][1]).toEqual({ autoAdvance: false });
  });

  it("POST rejects invalid bodies with 400 + issues and never calls the service", async () => {
    const { POST } = await import("@/app/api/claims/route");
    const res = await POST(req("/api/claims", { body: { narrative: "", estimatedLossCents: -5 } }));
    expect(res.status).toBe(400);
    const b = await read(res);
    expect((b.issues as { path: string }[]).map((i) => i.path)).toEqual(expect.arrayContaining(["narrative", "estimatedLossCents"]));
    expect(service.submitClaim).not.toHaveBeenCalled();
  });

  it("POST maps a service ValidationError to 400", async () => {
    const { POST } = await import("@/app/api/claims/route");
    service.submitClaim.mockRejectedValue(new ValidationError("notification cannot be in the future", [{ path: "receivedAt", message: "future" }]));
    const res = await POST(req("/api/claims", { body: { narrative: "x" } }));
    expect(res.status).toBe(400);
    expect((await read(res)).error).toMatch(/future/);
  });

  it("GET lists claims, optionally filtered by status", async () => {
    const { GET } = await import("@/app/api/claims/route");
    service.listClaims.mockResolvedValue([makeClaimFixture(), makeClaimFixture({ id: "CLM-2026-000002", status: "closed" })]);
    const all = await read(await GET(req("/api/claims")));
    expect(all.count).toBe(2);
    const closed = await read(await GET(req("/api/claims?status=closed")));
    expect(closed.count).toBe(1);
  });
});

describe("/api/claims/[id]", () => {
  it("GET returns 404 for unknown claims", async () => {
    const { GET } = await import("@/app/api/claims/[id]/route");
    service.getClaim.mockResolvedValue(undefined);
    const res = await GET(req("/api/claims/CLM-X"), params("CLM-X"));
    expect(res.status).toBe(404);
  });

  it("advance 404s before running an unknown claim", async () => {
    const { POST } = await import("@/app/api/claims/[id]/advance/route");
    service.getClaim.mockResolvedValue(undefined);
    expect((await POST(req("/api/claims/CLM-X/advance", { body: {} }), params("CLM-X"))).status).toBe(404);
    expect(service.advance).not.toHaveBeenCalled();
  });

  it("advance reports a halted run", async () => {
    const { POST } = await import("@/app/api/claims/[id]/advance/route");
    const failed = makeClaimFixture({ status: "failed" });
    failed.run.steps = [{ id: "payment", agent: "payment-agent", status: "failed", attempts: 1, error: "payout failed" }];
    service.getClaim.mockResolvedValue(failed);
    service.advance.mockResolvedValue(failed);
    const b = await read(await POST(req("/api/claims/CLM-2026-000001/advance", { body: {} }), params("CLM-2026-000001")));
    expect(b.message).toBe("Run halted at payment: payout failed");
  });
});

describe("/api/claims/[id]/review", () => {
  it("rejects a denial without a provision (MDL-902 §7A)", async () => {
    const { POST } = await import("@/app/api/claims/[id]/review/route");
    const res = await POST(req("/api/claims/C/review", { body: { reviewer: "siu", decision: "deny" } }), params("C"));
    expect(res.status).toBe(400);
    expect(JSON.stringify(await read(res))).toMatch(/denialProvision/);
    expect(service.recordHumanReview).not.toHaveBeenCalled();
  });

  it("passes a cleaned HumanReviewInput to the service", async () => {
    const { POST } = await import("@/app/api/claims/[id]/review/route");
    const decided = makeClaimFixture({ status: "paid" });
    decided.decision = { outcome: "approved", payoutCents: 1_620_000, decidedAt: "2026-11-30T00:00:00Z", decidedBy: { type: "human", id: "adjuster.lee" } };
    service.recordHumanReview.mockResolvedValue(decided);
    const res = await POST(
      req("/api/claims/CLM-2026-000001/review", {
        body: { reviewer: "adjuster.lee", decision: "adjust", approvedPayoutCents: 1_620_000, denialProvision: "ignored", reasonCode: "BETTERMENT_REMOVED" },
      }),
      params("CLM-2026-000001"),
    );
    expect(res.status).toBe(200);
    expect(service.recordHumanReview).toHaveBeenCalledWith("CLM-2026-000001", {
      reviewer: "adjuster.lee",
      decision: "adjust",
      approvedPayoutCents: 1_620_000,
      reasonCode: "BETTERMENT_REMOVED",
    });
    expect((await read(res)).message).toMatch(/Approved \$16,200\.00/);
  });

  it("maps ConflictError (claim not awaiting review) to 409", async () => {
    const { POST } = await import("@/app/api/claims/[id]/review/route");
    service.recordHumanReview.mockRejectedValue(new ConflictError("Claim C is closed"));
    const res = await POST(req("/api/claims/C/review", { body: { reviewer: "a", decision: "approve" } }), params("C"));
    expect(res.status).toBe(409);
  });

  it("maps NotFoundError to 404", async () => {
    const { POST } = await import("@/app/api/claims/[id]/review/route");
    service.recordHumanReview.mockRejectedValue(new NotFoundError("Claim C not found"));
    expect((await POST(req("/api/claims/C/review", { body: { reviewer: "a", decision: "approve" } }), params("C"))).status).toBe(404);
  });
});

describe("audit, charter, sweep, demo", () => {
  it("audit-pack downloads as an attachment", async () => {
    const { GET } = await import("@/app/api/claims/[id]/audit-pack/route");
    service.getClaim.mockResolvedValue(makeClaimFixture());
    service.listAudit.mockResolvedValue([{}, {}]);
    service.verifyLedger.mockResolvedValue({ ok: true, count: 2, headHash: "h" });
    const res = await GET(req("/api/claims/CLM-2026-000001/audit-pack"), params("CLM-2026-000001"));
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="CLM-2026-000001-audit-pack.json"');
    expect(await read(res)).toEqual({ claimId: "CLM-2026-000001", events: 2, chainOk: true });
    expect(service.listAudit).toHaveBeenCalledWith({ claimId: "CLM-2026-000001" });
  });

  it("audit validates ?limit", async () => {
    const { GET } = await import("@/app/api/audit/route");
    expect((await GET(req("/api/audit?limit=abc"))).status).toBe(400);
    service.listAudit.mockResolvedValue([]);
    await GET(req("/api/audit?claimId=CLM-1&limit=25"));
    expect(service.listAudit).toHaveBeenCalledWith({ claimId: "CLM-1", limit: 25 });
  });

  it("charter amendments validate status and reviewer", async () => {
    const { POST } = await import("@/app/api/charter/amendments/[id]/route");
    expect((await POST(req("/api/charter/amendments/p1", { body: { status: "maybe", reviewer: "gov" } }), params("p1"))).status).toBe(400);
    service.resolveAmendment.mockResolvedValue({ id: "p1", status: "accepted" });
    const res = await POST(req("/api/charter/amendments/p1", { body: { status: "accepted", reviewer: "governance.lead" } }), params("p1"));
    expect(res.status).toBe(200);
    expect(service.resolveAmendment).toHaveBeenCalledWith("p1", "accepted", "governance.lead");
  });

  it("sla-sweep accepts an empty body or an as-of date", async () => {
    const { POST } = await import("@/app/api/sla-sweep/route");
    service.slaSweep.mockResolvedValue({ asOf: "x", examined: 2, statusLettersSent: [{ claimId: "C", communicationId: "m" }], breaches: [] });
    const res = await POST(req("/api/sla-sweep", { method: "POST" }));
    expect(res.status).toBe(200);
    expect(service.slaSweep).toHaveBeenLastCalledWith(undefined);
    expect((await read(res)).message).toBe("Swept 2 open claims: 1 status letter sent, 0 breaches outstanding.");
    await POST(req("/api/sla-sweep", { body: { asOf: "2027-01-15" } }));
    expect((service.slaSweep.mock.calls.at(-1)?.[0] as Date).toISOString()).toBe("2027-01-15T00:00:00.000Z");
    expect((await POST(req("/api/sla-sweep", { body: { asOf: "soon" } }))).status).toBe(400);
  });

  it("demo seed summarizes what was loaded", async () => {
    const { POST } = await import("@/app/api/demo/seed/route");
    service.seedDemo.mockResolvedValue([makeClaimFixture({ status: "closed" }), makeClaimFixture({ id: "CLM-2026-000002" })]);
    const res = await POST(req("/api/demo/seed", { body: {} }));
    expect(res.status).toBe(201);
    expect((await read(res)).message).toBe("Loaded 2 demo claims — 1 waiting for human review.");
  });

  it("mutating routes are guarded when MERIDIAN_ADMIN_TOKEN is set", async () => {
    process.env.MERIDIAN_ADMIN_TOKEN = "tok";
    const reset = await import("@/app/api/demo/reset/route");
    expect((await reset.POST(req("/api/demo/reset", { body: {} }))).status).toBe(401);
    expect(service.reset).not.toHaveBeenCalled();
    const ok = await reset.POST(req("/api/demo/reset", { body: {}, headers: { authorization: "Bearer tok" } }));
    expect(ok.status).toBe(200);
    expect(service.reset).toHaveBeenCalledOnce();
    const claims = await import("@/app/api/claims/route");
    expect((await claims.POST(req("/api/claims", { body: { narrative: "x" } }))).status).toBe(401);
    // Reads stay open.
    service.listClaims.mockResolvedValue([]);
    expect((await claims.GET(req("/api/claims"))).status).toBe(200);
  });

  it("unexpected service failures become opaque 500s", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { GET } = await import("@/app/api/metrics/route");
    service.metrics.mockRejectedValue(new Error("ENOENT /secret/path"));
    const res = await GET();
    expect(res.status).toBe(500);
    expect(JSON.stringify(await read(res))).not.toContain("/secret/path");
    spy.mockRestore();
  });
});

describe("/api/admin/session", () => {
  it("reports POC mode when no admin token is configured", async () => {
    const { POST } = await import("@/app/api/admin/session/route");
    const res = await POST(req("/api/admin/session", { body: { token: "x" } }));
    expect(res.status).toBe(200);
    expect((await read(res)).required).toBe(false);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("sets an HttpOnly SameSite=Strict cookie only for the right token", async () => {
    process.env.MERIDIAN_ADMIN_TOKEN = "tok";
    const { POST, DELETE } = await import("@/app/api/admin/session/route");
    expect((await POST(req("/api/admin/session", { body: { token: "wrong" } }))).status).toBe(401);
    const ok = await POST(req("/api/admin/session", { body: { token: "tok" }, headers: { "x-forwarded-proto": "https" } }));
    const cookie = ok.headers.get("set-cookie") ?? "";
    // A signed, expiring session — never the raw token.
    expect(cookie).toMatch(/^meridian_admin=v1\.\d+\.[\w-]+;/);
    expect(cookie).not.toContain("meridian_admin=tok;");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain("Secure");
    const out = await DELETE(req("/api/admin/session", { method: "DELETE" }));
    expect(out.headers.get("set-cookie")).toMatch(/Max-Age=0/);
  });
});
