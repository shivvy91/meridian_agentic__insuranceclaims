/**
 * Route handlers of the Proving Cohort: POST /api/demo/cohort (admin, destructive) and GET /api/insights/cohort.
 *
 * Request validation, the admin guard and status mapping run against a mocked facade. The 409 for a live
 * integration and one end-to-end seeding run against a real service, because the guard that matters lives in
 * seedCohort, not in the route.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeInsightDeps, scenarioSubmission } from "../helpers";
import { DEFAULT_ROUTING } from "@/agents/assayer/charter";
import { ConflictError, ValidationError } from "@/core/errors";
import type { MeridianService } from "@/core/service";
import type { CohortResult, CohortStatus } from "@/core/types";
import { COHORT_ERROR_PREFIX, seedCohort } from "@/insights/cohort";
import { makeClaimFixture } from "../ui/fixtures";

const fake = {
  cohortStatus: vi.fn(),
  seedCohort: vi.fn(),
  listClaims: vi.fn(),
};
const state = vi.hoisted(() => ({ service: undefined as unknown }));

// Keep the real runtime (the helpers build real services from it) and replace only the process singleton.
vi.mock("@/core/runtime", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/core/runtime")>()), getMeridian: () => state.service }));

const STATUS: CohortStatus = {
  loaded: true,
  generator: "proving-cohort/1",
  seed: 7,
  waves: 2,
  claims: 70,
  dayZero: "2026-11-30T12:00:00.000Z",
  endsAt: "2027-01-19T12:00:00.000Z",
  charterVersions: ["1.0.0", "1.1.0"],
  plantedEffects: ["3 reviews were held"],
  crossClaimSignals: 4,
  routing: { ...DEFAULT_ROUTING },
  notes: [],
};
const RESULT: CohortResult = { status: STATUS, claims: 70, reviews: 51, sweeps: 41, payoutReversals: 3, ledgerOk: true, elapsedMs: 56_000 };

const req = (url: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
  new Request(`http://localhost${url}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    body: init.body === undefined ? undefined : typeof init.body === "string" ? init.body : JSON.stringify(init.body),
    headers: { "content-type": "application/json", ...init.headers },
  });
const read = async (res: Response) => (await res.json()) as Record<string, unknown>;
const post = async (body?: unknown, headers?: Record<string, string>) => {
  const { POST } = await import("@/app/api/demo/cohort/route");
  return POST(req("/api/demo/cohort", { method: "POST", body, headers }));
};

beforeEach(() => {
  for (const fn of Object.values(fake)) fn.mockReset();
  fake.cohortStatus.mockResolvedValue({ loaded: false });
  fake.listClaims.mockResolvedValue([]);
  fake.seedCohort.mockResolvedValue(RESULT);
  state.service = fake;
  delete process.env.MERIDIAN_ADMIN_TOKEN;
});
afterEach(() => {
  delete process.env.MERIDIAN_ADMIN_TOKEN;
});

describe("POST /api/demo/cohort", () => {
  it("seeds with the defaults on a bare POST and answers 201 with the result", async () => {
    const res = await post();
    expect(res.status).toBe(201);
    expect(res.headers.get("content-type")).toMatch(/application\/json/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await read(res);
    expect(body.result).toEqual(RESULT);
    expect(body.message).toMatch(/70 synthetic claims, 51 scripted reviews, 41 daily sweeps \(seed 7\)\. Ledger intact\./);
    expect(fake.seedCohort).toHaveBeenCalledTimes(1);
    expect(fake.seedCohort).toHaveBeenCalledWith({});
  });

  it("passes seed, waves and sample through", async () => {
    expect((await post({ seed: 11, waves: 1, sample: 12 })).status).toBe(201);
    expect(fake.seedCohort).toHaveBeenCalledWith({ seed: 11, waves: 1, sample: 12 });
  });

  it("is admin-guarded: no token, a wrong token and a cross-site request never reach the seeder", async () => {
    process.env.MERIDIAN_ADMIN_TOKEN = "tok";
    const missing = await post({});
    expect(missing.status).toBe(401);
    expect((await read(missing)).code).toBe("unauthorized");
    expect((await post({}, { authorization: "Bearer wrong" })).status).toBe(401);
    const crossSite = await post({}, { authorization: "Bearer tok", "sec-fetch-site": "cross-site" });
    expect(crossSite.status).toBe(403);
    const foreignOrigin = await post({}, { authorization: "Bearer tok", origin: "https://evil.example" });
    expect(foreignOrigin.status).toBe(403);
    expect(fake.seedCohort).not.toHaveBeenCalled();

    expect((await post({}, { authorization: "Bearer tok" })).status).toBe(201);
    expect(fake.seedCohort).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a negative seed", { seed: -1 }],
    ["a fractional seed", { seed: 1.5 }],
    ["a seed past 32 bits", { seed: 2 ** 32 }],
    ["a string seed", { seed: "7" }],
    ["three waves", { waves: 3 }],
    ["zero waves", { waves: 0 }],
    ["a zero sample", { sample: 0 }],
    ["a fractional sample", { sample: 1.5 }],
    ["an unknown key (a typo must not seed the default cohort)", { wave: 1 }],
    ["an array body", [1, 2]],
    ["a null option", { seed: null }],
  ])("rejects %s with 400 before anything is reset", async (_name, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect((await read(res)).code).toBe("validation_error");
    expect(fake.seedCohort).not.toHaveBeenCalled();
  });

  it("rejects malformed JSON, a non-JSON content type and an oversized body with 400", async () => {
    expect((await post("{not json")).status).toBe(400);
    expect((await post("seed=7", { "content-type": "application/x-www-form-urlencoded" })).status).toBe(400);
    expect((await post(JSON.stringify({ pad: "x".repeat(300_000) }))).status).toBe(400);
    expect(fake.seedCohort).not.toHaveBeenCalled();
  });

  it("maps the service's errors: ValidationError 400, ConflictError 409, anything else an opaque 500", async () => {
    fake.seedCohort.mockRejectedValueOnce(new ValidationError("Invalid cohort options: sample must be an integer between 1 and 35", [{ path: "sample", message: "out of range" }]));
    const invalid = await post({ sample: 900 });
    expect(invalid.status).toBe(400);
    expect((await read(invalid)).issues).toEqual([{ path: "sample", message: "out of range" }]);

    fake.seedCohort.mockRejectedValueOnce(new ConflictError("A Proving Cohort is already being seeded into this store."));
    const busy = await post({});
    expect(busy.status).toBe(409);
    expect(await read(busy)).toMatchObject({ code: "conflict", error: "A Proving Cohort is already being seeded into this store." });

    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    fake.seedCohort.mockRejectedValueOnce(new Error("ENOSPC /secret/path"));
    const boom = await post({});
    quiet.mockRestore();
    expect(boom.status).toBe(500);
    expect(JSON.stringify(await read(boom))).not.toContain("ENOSPC");
  });

  it("says so in the message when seeding recorded errors or the ledger did not verify", async () => {
    fake.seedCohort.mockResolvedValueOnce({ ...RESULT, ledgerOk: false, status: { ...STATUS, notes: [`${COHORT_ERROR_PREFIX}review of CLM-2026-000004 skipped`, "a plain note"] } });
    const body = await read(await post({}));
    expect(body.message).toMatch(/Ledger BROKEN; 1 seeding error\(s\)/);
  });

  it("returns 409 when any integration is live, and the store is left as it was", async () => {
    const { meridian, deps } = makeInsightDeps({ config: { routing: { ...DEFAULT_ROUTING } } });
    const existing = await meridian.submitClaim(scenarioSubmission("clean-auto"));
    for (const name of ["stripe", "salesforce", "email", "vercel"] as const) {
      const live = { ...deps, config: { ...deps.config, [name]: { ...deps.config[name], live: true } } };
      state.service = { seedCohort: (opts: Parameters<MeridianService["seedCohort"]>[0]) => seedCohort(live, opts) };
      const res = await post({ sample: 2, waves: 1 });
      expect(res.status, name).toBe(409);
      const body = await read(res);
      expect(body.code).toBe("conflict");
      expect(body.error).toContain(`live now: ${name}`);
    }
    expect((await meridian.listClaims()).map((c) => c.id)).toEqual([existing.id]);
    expect((await meridian.cohortStatus()).loaded).toBe(false);
  });

  it("end to end on a real service: seeds a sampled cohort, then GET reports it and separates live claims", async () => {
    const { meridian } = makeInsightDeps({ config: { routing: { ...DEFAULT_ROUTING } } });
    state.service = meridian;
    const res = await post({ sample: 2, waves: 1, seed: 5 });
    expect(res.status).toBe(201);
    const body = await read(res);
    const result = body.result as CohortResult;
    expect(result.claims).toBe(2);
    expect(result.ledgerOk).toBe(true);
    expect(result.status).toMatchObject({ loaded: true, seed: 5, waves: 1, claims: 2 });

    const { GET } = await import("@/app/api/insights/cohort/route");
    const seeded = await read(await GET());
    expect(seeded.cohort).toEqual(result.status);
    expect(seeded.claims).toEqual({ total: 2, synthetic: 2, live: 0 });

    // A claim filed by a person afterwards is live, not synthetic.
    await meridian.submitClaim(scenarioSubmission("clean-auto"));
    expect((await read(await GET())).claims).toEqual({ total: 3, synthetic: 2, live: 1 });
  }, 120_000);
});

describe("GET /api/insights/cohort", () => {
  it("answers { loaded: false } and zero counts on an empty store", async () => {
    const { GET } = await import("@/app/api/insights/cohort/route");
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await read(res)).toEqual({ cohort: { loaded: false }, claims: { total: 0, synthetic: 0, live: 0 } });
  });

  it("returns the marker and counts synthetic and live claims separately", async () => {
    fake.cohortStatus.mockResolvedValue(STATUS);
    fake.listClaims.mockResolvedValue([
      makeClaimFixture({ id: "CLM-2026-000001", submission: { channel: "web", receivedAt: "2026-11-30T12:00:00.000Z", narrative: "x", scenario: "cohort:A:clean-auto" } }),
      makeClaimFixture({ id: "CLM-2026-000002", submission: { channel: "web", receivedAt: "2026-11-30T12:00:00.000Z", narrative: "x", scenario: "cohort:B:clean-auto" } }),
      makeClaimFixture({ id: "CLM-2026-000003", submission: { channel: "web", receivedAt: "2026-11-30T12:00:00.000Z", narrative: "x", scenario: "clean-auto" } }),
      makeClaimFixture({ id: "CLM-2026-000004" }),
    ]);
    const { GET } = await import("@/app/api/insights/cohort/route");
    expect(await read(await GET())).toEqual({ cohort: STATUS, claims: { total: 4, synthetic: 2, live: 2 } });
  });

  it("is read-only: there is no POST, PUT or DELETE on the status route", async () => {
    const route = (await import("@/app/api/insights/cohort/route")) as Record<string, unknown>;
    expect(Object.keys(route).filter((k) => /^(POST|PUT|PATCH|DELETE)$/.test(k))).toEqual([]);
    const seedRoute = (await import("@/app/api/demo/cohort/route")) as Record<string, unknown>;
    expect(Object.keys(seedRoute).filter((k) => /^(GET|PUT|PATCH|DELETE)$/.test(k))).toEqual([]);
    expect(seedRoute.runtime).toBe("nodejs");
    expect(seedRoute.dynamic).toBe("force-dynamic");
    expect(route.runtime).toBe("nodejs");
    expect(route.dynamic).toBe("force-dynamic");
  });

  it("maps a store failure to an opaque 500", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    fake.listClaims.mockRejectedValue(new Error("disk gone"));
    const { GET } = await import("@/app/api/insights/cohort/route");
    const res = await GET();
    quiet.mockRestore();
    expect(res.status).toBe(500);
    expect(JSON.stringify(await read(res))).not.toContain("disk gone");
  });
});
