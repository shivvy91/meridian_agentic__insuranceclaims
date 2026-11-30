/**
 * Security review · the Process Insights route handlers.
 *
 * Regression tests for what the review changed, plus one sweep over every new mutating route:
 *
 *  - the text of a pasted document needs the admin guard: `GET /api/sourcebook/sources?include=text`, and the
 *    quotations and statements in `GET /api/sourcebook/drafts` (a run's findings are passages of the document);
 *  - `POST /api/demo/cohort` says what state the store is in when seeding fails after the wipe;
 *  - every new POST route runs the guard before it reads the body, the path or the store;
 *  - `POST /api/charter/dossier/publish` refuses (409) when the stamp or a generated file is no longer the one the
 *    publisher was shown, not only when the charter's canonical hash moved;
 *  - no open GET route of the area returns claimant details, or text of a pasted document that nobody has filed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeInsightDeps, scenarioSubmission } from "../helpers";
import { DEFAULT_ROUTING } from "@/agents/assayer/charter";
import type { MeridianService } from "@/core/service";
import type { DraftingRun, ProcessCharter, SourceDocument } from "@/core/types";
import { SEEDING_UNFINISHED_NOTE, seedCohort } from "@/insights/cohort";
import { DEFAULT_COHORT_SEED } from "@/insights/cohort/plan";
import { buildDossier, loadDossierInputs } from "@/insights/dossier";
import { DOSSIER_PUBLISHED_ACTION } from "@/insights/dossier/publish";
import { addSource, draftFromSource } from "@/insights/sourcebook";

const state = vi.hoisted(() => ({ service: undefined as unknown }));

// Keep the real runtime (the helpers build real services from it) and replace only the process singleton.
vi.mock("@/core/runtime", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/core/runtime")>()), getMeridian: () => state.service }));

const TOKEN = "review-token";
const BEARER = { authorization: `Bearer ${TOKEN}` };
const CROSS_SITE = { "sec-fetch-site": "cross-site", origin: "https://evil.example" };

const SECRET_SENTENCE = "A second adjuster must sign off on any payout above $2,500 for the Halvorsen account.";
const MEMO = `Internal desk memo\n\n${SECRET_SENTENCE}\n\nThe reviewer must record the lender name before any payment on a mortgaged home.\n`;

type Init = { body?: unknown; headers?: Record<string, string>; method?: string };
const req = (url: string, init: Init = {}) =>
  new Request(`http://localhost${url}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    body: init.body === undefined ? undefined : typeof init.body === "string" ? init.body : JSON.stringify(init.body),
    headers: { "content-type": "application/json", ...init.headers },
  });
const read = async (res: Response) => (await res.json()) as Record<string, unknown>;

async function getSources(query = "", headers?: Record<string, string>) {
  const { GET } = await import("@/app/api/sourcebook/sources/route");
  return GET(req(`/api/sourcebook/sources${query}`, { headers }));
}
async function getDrafts(query = "", headers?: Record<string, string>) {
  const { GET } = await import("@/app/api/sourcebook/drafts/route");
  return GET(req(`/api/sourcebook/drafts${query}`, { headers }));
}

/** A real service holding one pasted document and one drafting run of it. */
async function withMemo(): Promise<{ meridian: MeridianService; source: SourceDocument; run: DraftingRun }> {
  const { meridian, deps } = makeInsightDeps();
  const source = await addSource(deps, { title: "Desk memo", kind: "policy_memo", text: MEMO }, "process.analyst");
  const run = await draftFromSource(deps, source.id, "process.analyst");
  state.service = meridian;
  return { meridian, source, run };
}

beforeEach(() => {
  delete process.env.MERIDIAN_ADMIN_TOKEN;
});
afterEach(() => {
  delete process.env.MERIDIAN_ADMIN_TOKEN;
  vi.restoreAllMocks();
});

/* ───────────────────────────── Document text needs the guard ───────────────────────────── */

describe("GET /api/sourcebook/sources?include=text is behind the admin guard", () => {
  it("answers 401 without a credential and 200 with one; the metadata list stays open", async () => {
    await withMemo();
    process.env.MERIDIAN_ADMIN_TOKEN = TOKEN;

    const open = await getSources();
    expect(open.status).toBe(200);
    expect(JSON.stringify(await read(open))).not.toContain("Halvorsen");

    const anonymous = await getSources("?include=text");
    expect(anonymous.status).toBe(401);
    expect(JSON.stringify(await read(anonymous))).not.toContain("Halvorsen");

    const wrong = await getSources("?include=text", { authorization: "Bearer not-the-token" });
    expect(wrong.status).toBe(401);

    const admin = await getSources("?include=text", BEARER);
    expect(admin.status).toBe(200);
    expect(((await read(admin)).sources as SourceDocument[])[0].text).toBe(MEMO);
  });

  it("does not read the store for a refused request", async () => {
    const listSources = vi.fn().mockResolvedValue([]);
    state.service = { listSources };
    process.env.MERIDIAN_ADMIN_TOKEN = TOKEN;
    expect((await getSources("?include=text")).status).toBe(401);
    expect(listSources).not.toHaveBeenCalled();
  });

  it("refuses a cross-site read of the text even in local mode with no token, and still validates include first", async () => {
    await withMemo();
    const crossSite = await getSources("?include=text", CROSS_SITE);
    expect(crossSite.status).toBe(403);
    expect(JSON.stringify(await read(crossSite))).not.toContain("Halvorsen");
    // Local mode, same origin: the open proof-of-concept behaviour is unchanged.
    expect((await getSources("?include=text")).status).toBe(200);
    process.env.MERIDIAN_ADMIN_TOKEN = TOKEN;
    expect((await getSources("?include=everything")).status).toBe(400);
  });
});

describe("GET /api/sourcebook/drafts carries document text only behind the admin guard", () => {
  it("lists runs without quotations or statements by default", async () => {
    const { run } = await withMemo();
    expect(run.findings.some((f) => f.quote.includes("Halvorsen"))).toBe(true);
    process.env.MERIDIAN_ADMIN_TOKEN = TOKEN;

    const res = await getDrafts();
    expect(res.status).toBe(200);
    const body = await read(res);
    const text = JSON.stringify(body);
    expect(text).not.toContain("Halvorsen");
    expect(text).not.toContain("lender name");
    const listed = (body.runs as DraftingRun[])[0];
    // Everything that is not document text is still there.
    expect(listed.findings.map((f) => Object.keys(f).sort())).toEqual(run.findings.map((f) => Object.keys(f).filter((k) => k !== "quote" && k !== "statement").sort()));
    expect(listed.findings.map((f) => [f.id, f.kind, f.step, f.start, f.end, f.status])).toEqual(run.findings.map((f) => [f.id, f.kind, f.step, f.start, f.end, f.status]));
    expect({ ...listed, findings: [] }).toEqual({ ...run, findings: [] });
  });

  it("returns the findings whole with ?include=text for an admin, and 401 / 403 / 400 otherwise", async () => {
    const { run, source } = await withMemo();
    process.env.MERIDIAN_ADMIN_TOKEN = TOKEN;

    const anonymous = await getDrafts("?include=text");
    expect(anonymous.status).toBe(401);
    expect(JSON.stringify(await read(anonymous))).not.toContain("Halvorsen");

    const admin = await getDrafts(`?include=text&sourceId=${source.id}`, BEARER);
    expect(admin.status).toBe(200);
    expect(await read(admin)).toEqual({ count: 1, runs: [run] });

    expect((await getDrafts("?include=text", { ...BEARER, ...CROSS_SITE })).status).toBe(403);
    expect((await getDrafts("?include=quotes", BEARER)).status).toBe(400);
  });
});

/* ───────────────────────────── Cohort seeding that fails after the wipe ───────────────────────────── */

describe("POST /api/demo/cohort says what state the store is in when seeding fails part-way", () => {
  const post = async (body?: unknown) => {
    const { POST } = await import("@/app/api/demo/cohort/route");
    return POST(req("/api/demo/cohort", { method: "POST", body }));
  };

  it("an unexpected failure is still opaque about the cause, and no longer silent about the wipe", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    state.service = {
      seedCohort: vi.fn().mockRejectedValue(new Error("ENOSPC: no space left on device, write /srv/secret/audit.json")),
      listClaims: vi.fn().mockResolvedValue([]),
      cohortStatus: vi.fn().mockResolvedValue({ loaded: false }),
    };
    const res = await post({});
    expect(res.status).toBe(500);
    const body = await read(res);
    expect(body.code).toBe("cohort_seeding_failed");
    expect(body.error).toMatch(/failed part-way/);
    expect(body.error).toMatch(/wiped before the cohort is played/);
    expect(body.error).toMatch(/holds 0 claims now and no cohort marker/);
    expect(body.store).toEqual({ claims: 0, cohortMarker: false, seedingUnfinished: false });
    expect(typeof body.errorId).toBe("string");
    const text = JSON.stringify(body);
    expect(text).not.toContain("ENOSPC");
    expect(text).not.toContain("/srv/secret");
    expect(text).not.toMatch(/\bat \w+ \(/);
    // The cause is logged on the server under the same id.
    expect(quiet.mock.calls.some((call) => String(call[0]).includes(String(body.errorId)))).toBe(true);
  });

  it("still answers when the store cannot be read afterwards", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    state.service = { seedCohort: vi.fn().mockRejectedValue(new Error("boom")), listClaims: vi.fn().mockRejectedValue(new Error("also boom")), cohortStatus: vi.fn().mockResolvedValue({ loaded: false }) };
    const body = await read(await post({}));
    expect(body.code).toBe("cohort_seeding_failed");
    expect(body.error).toMatch(/Its state could not be read/);
    expect(body.store).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("boom");
  });

  it("on a real service: the claim that was there is gone, part of a cohort is on file and marked unfinished, and the response says so", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { meridian, deps } = makeInsightDeps({ config: { routing: { ...DEFAULT_ROUTING } } });
    const before = await meridian.submitClaim(scenarioSubmission("clean-auto"));
    // The last write of a seeding run fails: everything before it (the wipe, the claims) has happened.
    const ledger = new Proxy(deps.ledger, {
      get(target, key) {
        if (key === "append") {
          return async (event: Parameters<typeof target.append>[0]) => {
            if (event.action === "cohort.seeded") throw new Error("EIO: write failed at /data/audit.json");
            return target.append(event);
          };
        }
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    state.service = {
      seedCohort: (opts: Parameters<MeridianService["seedCohort"]>[0]) => seedCohort({ ...deps, ledger }, opts),
      listClaims: () => meridian.listClaims(),
      cohortStatus: () => meridian.cohortStatus(),
    };

    const res = await post({ sample: 2, waves: 1 });
    expect(res.status).toBe(500);
    const body = await read(res);
    expect(body.code).toBe("cohort_seeding_failed");
    expect(body.store).toEqual({ claims: 2, cohortMarker: true, seedingUnfinished: true });
    expect(body.error).toMatch(/holds 2 claims now and a cohort marker that says seeding did not finish/);
    expect(JSON.stringify(body)).not.toContain("EIO");

    // What the response describes is what happened: the synthetic claims are labelled as an unfinished cohort.
    const after = await meridian.listClaims();
    expect(after).toHaveLength(2);
    expect(after.some((c) => c.submission.narrative === before.submission.narrative && c.createdAt === before.createdAt)).toBe(false);
    const status = await meridian.cohortStatus();
    expect(status.loaded).toBe(true);
    expect(status.notes).toEqual([SEEDING_UNFINISHED_NOTE]);
  }, 120_000);

  it("a failure after the wipe leaves the synthetic claims marked as an unfinished cohort; a finished run replaces the mark", async () => {
    const { meridian, deps } = makeInsightDeps({ config: { routing: { ...DEFAULT_ROUTING } } });
    await meridian.submitClaim(scenarioSubmission("clean-auto"));
    // The seeder's own service: note what the store says just before the first synthetic claim is written, and fail
    // the first call that is not caught inside the run (the closing list of claims), after the claims are on file.
    let markerBeforeFirstClaim: Awaited<ReturnType<MeridianService["cohortStatus"]>> | undefined;
    let claimsWhenItFailed = -1;
    const spawn: typeof deps.spawn = (now, patch) => {
      const sibling = deps.spawn(now, patch);
      return new Proxy(sibling, {
        get(target, key) {
          if (key === "submitClaim") {
            return async (...args: Parameters<MeridianService["submitClaim"]>) => {
              markerBeforeFirstClaim ??= await meridian.cohortStatus();
              return target.submitClaim(...args);
            };
          }
          if (key === "listClaims") {
            return async () => {
              claimsWhenItFailed = (await meridian.listClaims()).length;
              throw new Error("EIO: read failed");
            };
          }
          const value: unknown = Reflect.get(target, key);
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      });
    };
    await expect(seedCohort({ ...deps, spawn }, { sample: 2, waves: 1 })).rejects.toThrow(/EIO/);
    expect(claimsWhenItFailed).toBe(2);
    // The mark was on file before the first synthetic claim, and it is what the store holds after the failure.
    const expected = { loaded: true, generator: expect.any(String), seed: DEFAULT_COHORT_SEED, waves: 1, dayZero: expect.any(String), notes: [SEEDING_UNFINISHED_NOTE] };
    expect(markerBeforeFirstClaim).toMatchObject(expected);
    expect(await meridian.cohortStatus()).toMatchObject(expected);
    expect(await meridian.listClaims()).toHaveLength(2);

    // Seeding again to the end replaces the provisional mark: no note says seeding did not finish.
    const done = await seedCohort(deps, { sample: 1, waves: 1 });
    expect(done.status.notes ?? []).not.toContain(SEEDING_UNFINISHED_NOTE);
    expect((await meridian.cohortStatus()).notes ?? []).not.toContain(SEEDING_UNFINISHED_NOTE);
    expect((await meridian.cohortStatus()).claims).toBe(1);
  }, 120_000);

  it("leaves the refusals as they were: 400 and 409 say nothing was changed and carry their own codes", async () => {
    const { ConflictError, ValidationError } = await import("@/core/errors");
    const seed = vi.fn();
    state.service = { seedCohort: seed };
    seed.mockRejectedValueOnce(new ConflictError("A Proving Cohort is already being seeded into this store."));
    const busy = await post({});
    expect(busy.status).toBe(409);
    expect((await read(busy)).code).toBe("conflict");
    seed.mockRejectedValueOnce(new ValidationError("Invalid cohort options: sample must be an integer between 1 and 35", [{ path: "sample", message: "out of range" }]));
    const invalid = await post({ sample: 900 });
    expect(invalid.status).toBe(400);
    expect((await read(invalid)).code).toBe("validation_error");
  });
});

/* ───────────────────────────── Every new mutating route ───────────────────────────── */

describe("every new POST route runs the admin guard before anything else", () => {
  const routes: [string, () => Promise<{ POST: (req: Request, ctx: never) => Promise<Response> }>, Record<string, string>][] = [
    ["/api/demo/cohort", () => import("@/app/api/demo/cohort/route") as never, {}],
    ["/api/sourcebook/sources", () => import("@/app/api/sourcebook/sources/route") as never, {}],
    ["/api/sourcebook/samples", () => import("@/app/api/sourcebook/samples/route") as never, {}],
    ["/api/sourcebook/sources/[id]/draft", () => import("@/app/api/sourcebook/sources/[id]/draft/route") as never, { id: "SRC-001" }],
    ["/api/sourcebook/drafts/[id]/findings/[findingId]/file", () => import("@/app/api/sourcebook/drafts/[id]/findings/[findingId]/file/route") as never, { id: "DRF-001", findingId: "F-1" }],
    ["/api/charter/proving-runs", () => import("@/app/api/charter/proving-runs/route") as never, {}],
    ["/api/charter/amendments/[id]/proving-run", () => import("@/app/api/charter/amendments/[id]/proving-run/route") as never, { id: "AMD-X-001" }],
    ["/api/charter/impact-amendments", () => import("@/app/api/charter/impact-amendments/route") as never, {}],
    ["/api/charter/dossier/publish", () => import("@/app/api/charter/dossier/publish/route") as never, {}],
  ];

  /** A facade on which any call at all is a test failure. */
  const untouchable = () => {
    const touched: string[] = [];
    const service = new Proxy(
      {},
      {
        get: (_target, key) => {
          touched.push(String(key));
          return () => Promise.reject(new Error(`the route called ${String(key)} before the guard`));
        },
      },
    );
    return { service, touched };
  };

  it.each(routes)("%s: 401 without a credential, 403 cross-site, and the body is never parsed first", async (path, load, params) => {
    const { POST } = await load();
    const ctx = { params: Promise.resolve(params) } as never;
    const { service, touched } = untouchable();
    state.service = service;
    process.env.MERIDIAN_ADMIN_TOKEN = TOKEN;

    // Malformed JSON, a form post and an oversized body would each be a 400 if the body were read before the guard.
    const bodies: Init[] = [
      { body: "{not json" },
      { body: "a=1", headers: { "content-type": "application/x-www-form-urlencoded" } },
      { body: "x".repeat(300_000) },
      { body: {} },
    ];
    for (const init of bodies) {
      const res = await POST(req(path, { method: "POST", ...init }), ctx);
      expect(res.status, `${path} ${String(init.body).slice(0, 12)}`).toBe(401);
      expect(res.headers.get("www-authenticate")).toMatch(/^Bearer/);
    }
    const wrong = await POST(req(path, { method: "POST", body: {}, headers: { authorization: "Bearer wrong" } }), ctx);
    expect(wrong.status).toBe(401);

    // Cross-site: refused with a valid credential, and refused in local mode with no token at all.
    expect((await POST(req(path, { method: "POST", body: {}, headers: { ...BEARER, ...CROSS_SITE } }), ctx)).status).toBe(403);
    expect((await POST(req(path, { method: "POST", body: {}, headers: { ...BEARER, origin: "null" } }), ctx)).status).toBe(403);
    delete process.env.MERIDIAN_ADMIN_TOKEN;
    expect((await POST(req(path, { method: "POST", body: {}, headers: CROSS_SITE }), ctx)).status).toBe(403);

    expect(touched).toEqual([]);
  });

  it.each(routes)("%s: with a credential, a non-JSON or malformed body is a 400 that names no internals", async (path, load, params) => {
    const { POST } = await load();
    const ctx = { params: Promise.resolve(params) } as never;
    const { service } = untouchable();
    state.service = service;
    process.env.MERIDIAN_ADMIN_TOKEN = TOKEN;
    for (const init of [{ body: "{not json" }, { body: "a=1", headers: { "content-type": "text/plain" } }, { body: JSON.stringify({ pad: "x".repeat(300_000) }) }] as Init[]) {
      const res = await POST(req(path, { method: "POST", ...init, headers: { ...init.headers, ...BEARER } }), ctx);
      expect(res.status, path).toBe(400);
      const body = await read(res);
      expect(body.code).toBe("validation_error");
      expect(JSON.stringify(body)).not.toMatch(/\bat \w+ \(|node_modules|\.ts:\d+/);
    }
  });
});

/* ───────────────────────────── Publishing what was shown ───────────────────────────── */

describe("POST /api/charter/dossier/publish records the dossier the publisher was shown, or nothing", () => {
  const publish = async (body: unknown) => (await import("@/app/api/charter/dossier/publish/route")).POST(req("/api/charter/dossier/publish", { body }));
  const dossierNow = async (meridian: MeridianService) => {
    const inputs = await loadDossierInputs(meridian);
    return buildDossier(inputs.charter, inputs.context);
  };
  const expectationOf = (d: Awaited<ReturnType<typeof dossierNow>>) => ({
    version: d.charterVersion,
    canonicalSha256: d.canonicalSha256,
    shown: { stamp: d.stamp, files: d.files.map((f) => ({ format: f.format, sha256: f.sha256 })) },
  });

  /** A store whose v1.0.0 snapshot was edited at rest after the page was rendered: the active document is untouched. */
  async function shownThenChanged() {
    const { meridian, deps } = makeInsightDeps();
    state.service = meridian;
    const shown = await dossierNow(meridian);
    const charters = deps.db.collection<{ id: string; charter: ProcessCharter }>("charters");
    const snapshot = (await charters.list()).find((c) => c.id !== "active" && c.charter.version === shown.charterVersion);
    if (!snapshot) throw new Error("no version snapshot");
    snapshot.charter.nodes[0].label = "FNOL intake (snapshot edited at rest)";
    await charters.upsert(snapshot);
    const published = async () => (await deps.ledger.list()).filter((e) => e.action === DOSSIER_PUBLISHED_ACTION);
    return { meridian, shown, now: await dossierNow(meridian), published };
  }

  it("409 when the stamp and the files changed though the charter did not; the canonical hash alone does not see it", async () => {
    const { shown, now, published } = await shownThenChanged();
    // The publisher was shown FINAL; what would be recorded now is a DRAFT with different files under the same hash.
    expect(shown.stamp).toBe("final");
    expect(now.stamp).toBe("draft");
    expect(now.canonicalSha256).toBe(shown.canonicalSha256);
    expect(now.files.find((f) => f.format === "md")?.sha256).not.toBe(shown.files.find((f) => f.format === "md")?.sha256);

    const res = await publish({ publishedBy: "records.clerk", ...expectationOf(shown) });
    expect(res.status).toBe(409);
    const body = await read(res);
    expect(body.code).toBe("conflict");
    expect(body.error).toMatch(/no longer the one that was reviewed/);
    expect(body.error).toMatch(/stamp is now DRAFT/);
    expect(await published()).toHaveLength(0);

    // The stamp alone, or one file alone, is enough to refuse.
    expect((await publish({ publishedBy: "records.clerk", version: shown.charterVersion, shown: { stamp: shown.stamp } })).status).toBe(409);
    expect((await publish({ publishedBy: "records.clerk", shown: { files: [{ format: "md", sha256: shown.files.find((f) => f.format === "md")?.sha256 }] } })).status).toBe(409);
    // The canonical hash alone is the check that was there before, and it passes: the charter did not change.
    expect(now.canonicalSha256).toBe(shown.canonicalSha256);
    expect(await published()).toHaveLength(0);

    // Publishing what is there now, knowingly, is recorded as what it is.
    const again = await publish({ publishedBy: "records.clerk", ...expectationOf(now) });
    expect(again.status).toBe(201);
    expect((await published()).map((e) => e.detail.stamp)).toEqual(["draft"]);
  });

  it("accepts a matching expectation, and still accepts a request that states none", async () => {
    const { meridian, deps } = makeInsightDeps();
    state.service = meridian;
    const shown = await dossierNow(meridian);
    expect((await publish({ publishedBy: "records.clerk", ...expectationOf(shown) })).status).toBe(201);
    expect((await publish({ publishedBy: "records.clerk" })).status).toBe(201);
    const events = (await deps.ledger.list()).filter((e) => e.action === DOSSIER_PUBLISHED_ACTION);
    expect(events).toHaveLength(2);
    // Hashes and counts only, as before: the expectation adds nothing to the event.
    expect(Object.keys(events[0].detail).sort()).toEqual(["active", "canonicalSha256", "charterVersion", "files", "stamp"]);
  });

  it("validates what was shown: a known stamp, lowercase hashes, each format once, no unknown member", async () => {
    const { meridian, deps } = makeInsightDeps();
    state.service = meridian;
    const hash = "a".repeat(64);
    for (const bad of [
      { shown: { stamp: "approved" } },
      { shown: { files: [{ format: "pdf", sha256: hash }] } },
      { shown: { files: [{ format: "md", sha256: hash.toUpperCase() }] } },
      { shown: { files: [{ format: "md", sha256: hash }, { format: "md", sha256: hash }] } },
      { shown: { files: [{ format: "md", sha256: hash, content: "# x" }] } },
      { shown: { files: "md" } },
      { shown: { stamp: "final", bytes: 1 } },
      { shown: "final" },
      // The stamp that is recorded is never taken from the request.
      { stamp: "final" },
    ]) {
      const res = await publish({ publishedBy: "records.clerk", ...bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect((await read(res)).code).toBe("validation_error");
    }
    expect((await deps.ledger.list()).filter((e) => e.action === DOSSIER_PUBLISHED_ACTION)).toHaveLength(0);
  });
});

/* ───────────────────────────── What the open GET routes carry ───────────────────────────── */

describe("the open GET routes of the area carry no claimant details and no unfiled document text", () => {
  const routes: [string, () => Promise<{ GET: (req: Request) => Promise<Response> }>][] = [
    ["/api/insights/event-log", () => import("@/app/api/insights/event-log/route") as never],
    ["/api/insights/event-log?format=xes", () => import("@/app/api/insights/event-log/route") as never],
    ["/api/insights/paths", () => import("@/app/api/insights/paths/route") as never],
    ["/api/insights/dwell", () => import("@/app/api/insights/dwell/route") as never],
    ["/api/insights/drivers", () => import("@/app/api/insights/drivers/route") as never],
    ["/api/insights/cohort", () => import("@/app/api/insights/cohort/route") as never],
    ["/api/sourcebook/sources", () => import("@/app/api/sourcebook/sources/route") as never],
    ["/api/sourcebook/drafts", () => import("@/app/api/sourcebook/drafts/route") as never],
    ["/api/charter", () => import("@/app/api/charter/route") as never],
    ["/api/charter/hallmarks", () => import("@/app/api/charter/hallmarks/route") as never],
    ["/api/charter/fineness", () => import("@/app/api/charter/fineness/route") as never],
    ["/api/charter/versions", () => import("@/app/api/charter/versions/route") as never],
    ["/api/charter/proving-runs", () => import("@/app/api/charter/proving-runs/route") as never],
    ["/api/charter/export?format=md", () => import("@/app/api/charter/export/route") as never],
    ["/api/charter/export?format=bpmn", () => import("@/app/api/charter/export/route") as never],
    ["/api/charter/export?format=json", () => import("@/app/api/charter/export/route") as never],
    ["/api/charter/diff?from=1.0.0&to=1.0.0", () => import("@/app/api/charter/diff/route") as never],
  ];

  it("with a claim through the pipeline and a drafted, unfiled memo on file", async () => {
    const { meridian, source, run } = await withMemo();
    const submission = scenarioSubmission("clean-auto");
    const claim = await meridian.submitClaim(submission);
    expect(run.findings.length).toBeGreaterThan(0);
    const claimant = [submission.claimantName, submission.claimantEmail, submission.claimantPhone, submission.policyNumber, submission.lossLocation, submission.narrative.slice(0, 40)].filter(
      (v): v is string => typeof v === "string" && v.length > 3,
    );
    expect(claimant.length).toBeGreaterThanOrEqual(4);
    const documentText = ["Halvorsen", "lender name", ...run.findings.map((f) => f.quote)];

    process.env.MERIDIAN_ADMIN_TOKEN = TOKEN;
    let sawClaimId = false;
    for (const [url, load] of routes) {
      const { GET } = await load();
      const res = await GET(req(url));
      expect(res.status, url).toBe(200);
      const body = await res.text();
      for (const needle of [...claimant, ...documentText]) expect(body.includes(needle), `${url} carries ${JSON.stringify(needle.slice(0, 24))}`).toBe(false);
      sawClaimId ||= body.includes(claim.id);
    }
    // The sweep read real data: the register names the claim by its id, and the list names the document by its id.
    expect(sawClaimId).toBe(true);
    expect(await (await getSources()).text()).toContain(source.id);
  });
});
