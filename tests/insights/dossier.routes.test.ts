/**
 * Routes and page of the Charter Dossier, the Fineness Check and the Hallmarks (WP6):
 *   GET /api/charter/export, POST /api/charter/dossier/publish, GET /api/charter/fineness, GET /api/charter/hallmarks,
 *   and /insights/dossier rendered to static markup.
 *
 * The handlers run against a REAL service on a temp store (simulated LLM, mock integrations): what matters here is
 * what reaches the ledger and what the files say about the stored charter, and a mocked facade would prove neither.
 * Only the process singleton is replaced. A stub facade is used where the point is that the store is not read, or
 * that an unexpected failure stays opaque.
 */
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TEST_NOW, makeInsightDeps } from "../helpers";
import { CONTROL_IDS, DEFAULT_PROCESS_CHARTER } from "@/agents/assayer/charter";
import type { MeridianService } from "@/core/service";
import type { CharterAmendment, CohortStatus, FinenessReport, Hallmark, ProcessCharter } from "@/core/types";
import type { InsightDeps } from "@/insights/deps";
import { buildDossier, loadDossierInputs } from "@/insights/dossier";
import { GENERATED_NOTE, canonicalCharterHash, sha256Hex, verifyCanonicalFile } from "@/insights/dossier/canonical";
import { DOSSIER_PUBLISHED_ACTION, dossierPublications, publicationStanding } from "@/insights/dossier/publish";
import { FINENESS_CHECK_IDS, FINENESS_QUESTIONS } from "@/insights/fineness";
import type { StepWarrantRow } from "@/insights/warrants";

const state = vi.hoisted(() => ({ service: undefined as unknown }));

// Keep the real runtime (the helpers build real services from it) and replace only the process singleton.
vi.mock("@/core/runtime", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/core/runtime")>()), getMeridian: () => state.service }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, refresh: () => undefined, replace: () => undefined, back: () => undefined, prefetch: () => undefined }),
  usePathname: () => "/insights/dossier",
}));

const AT = "2026-11-02T12:00:00.000Z";
const req = (url: string, init: RequestInit = {}) => new Request(`http://localhost${url}`, init);
const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  req(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

let meridian: MeridianService;
let deps: InsightDeps;

beforeEach(() => {
  ({ meridian, deps } = makeInsightDeps());
  state.service = meridian;
  delete process.env.MERIDIAN_ADMIN_TOKEN;
});
afterEach(() => {
  delete process.env.MERIDIAN_ADMIN_TOKEN;
  vi.restoreAllMocks();
});

/** Files a proposed amendment directly and has a person accept it through the service, publishing the next version. */
async function acceptAmendment(id: string, change: Record<string, unknown>, reviewer = "governance.lead"): Promise<void> {
  await meridian.getCharter();
  const proposal: CharterAmendment = { id, createdAt: AT, source: "human_correction", title: "t", description: "d", change, evidenceClaimIds: ["CLM-2026-000001", "CLM-2026-000002"], status: "proposed" };
  await deps.db.collection<CharterAmendment>("amendments").upsert(proposal);
  await meridian.resolveAmendment(id, "accepted", reviewer);
}

const ADD_PHOTOS = { kind: "add_control", node: "verify", control: { id: "CTRL-PHOTOS", kind: "evidence", description: "Photographs of the damage are on file before verification completes." } };

/** Changes the active charter document where it rests, leaving its version snapshot alone. */
async function editActiveAtRest(mutate: (charter: ProcessCharter) => void): Promise<void> {
  await meridian.getCharter();
  const charters = deps.db.collection<{ id: string; charter: ProcessCharter }>("charters");
  const active = await charters.get("active");
  if (!active) throw new Error("no active charter document");
  mutate(active.charter);
  await charters.upsert(active);
}

const published = async () => (await deps.ledger.list()).filter((e) => e.action === DOSSIER_PUBLISHED_ACTION);
const currentDossier = async (version?: string) => {
  const inputs = await loadDossierInputs(meridian, version);
  return buildDossier(inputs.charter, inputs.context);
};

/** A facade whose every read fails: a handler that answers without a 500 did not touch the store. */
const failingService = (message = "store unavailable") =>
  new Proxy(
    {},
    {
      get: () => () => Promise.reject(new Error(message)),
    },
  );

/* ───────────────────────────── GET /api/charter/export ───────────────────────────── */

describe("GET /api/charter/export", () => {
  const get = async (query: string) => (await import("@/app/api/charter/export/route")).GET(req(`/api/charter/export${query}`));

  it("serves each format as a download with its type, a safe file name and the hashes in headers", async () => {
    const dossier = await currentDossier();
    const expected = { md: "text/markdown; charset=utf-8", bpmn: "application/xml; charset=utf-8", json: "application/json; charset=utf-8" } as const;
    for (const format of ["md", "bpmn", "json"] as const) {
      const res = await get(`?format=${format}`);
      const file = dossier.files.find((f) => f.format === format);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe(expected[format]);
      expect(res.headers.get("content-disposition")).toBe(`attachment; filename="meridian-charter-v1.0.0.${format}"`);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
      expect(res.headers.get("x-meridian-canonical-sha256")).toBe(canonicalCharterHash(DEFAULT_PROCESS_CHARTER));
      expect(res.headers.get("x-meridian-dossier-stamp")).toBe("final");
      const body = await res.text();
      expect(body).toBe(file?.content);
      expect(res.headers.get("x-meridian-file-sha256")).toBe(sha256Hex(body));
    }
  });

  it("returns the procedure, the diagram and the canonical JSON, each opening with the version, the hash and the generated-from note", async () => {
    const hash = canonicalCharterHash(DEFAULT_PROCESS_CHARTER);
    const md = await (await get("?format=md")).text();
    expect(md.split("\n").slice(0, 5)).toEqual(["# Claims Adjudication — Process Charter: procedure", "", "- Charter version: 1.0.0", `- Canonical SHA-256: ${hash}`, `- ${GENERATED_NOTE}`]);
    const bpmn = await (await get("?format=BPMN")).text();
    expect(bpmn.split("\n")[0]).toBe('<?xml version="1.0" encoding="UTF-8"?>');
    expect(bpmn.split("\n")[1]).toContain(`Charter version 1.0.0. Canonical SHA-256 ${hash}. ${GENERATED_NOTE}`);
    const json = await (await get("?format=json")).text();
    expect(verifyCanonicalFile(json)).toEqual({ ok: true, stated: hash, actual: hash });
    expect(JSON.parse(json)).toMatchObject({ charterVersion: "1.0.0", canonicalSha256: hash, generatedFrom: GENERATED_NOTE, stamp: "final" });
  });

  it("is byte-identical across calls for the same charter version", async () => {
    for (const format of ["md", "bpmn", "json"]) {
      const first = await (await get(`?format=${format}`)).text();
      const second = await (await get(`?format=${format}&version=1.0.0`)).text();
      expect(second).toBe(first);
      expect(first.length).toBeGreaterThan(1000);
    }
  });

  it("rejects a missing or unsupported format with 400 before the store is read", async () => {
    state.service = failingService();
    for (const query of ["", "?format=", "?format=pdf", "?format=xml", "?format=md,json", "?format=..%2Fmd", "?version=1.0.0"]) {
      const res = await get(query);
      expect(res.status, query).toBe(400);
      expect(res.headers.get("content-type")).toContain("application/json");
      const body = (await res.json()) as { code: string; error: string };
      expect(body.code).toBe("validation_error");
      expect(body.error).toBe('format must be "md", "bpmn" or "json"');
    }
  });

  it("answers 404 for an unknown version and 400 for an absurd one, as JSON", async () => {
    const missing = await get("?format=md&version=9.9.9");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ code: "not_found", error: "Charter version 9.9.9 not found" });
    const absurd = await get(`?format=md&version=${"9".repeat(40)}`);
    expect(absurd.status).toBe(400);
    expect(((await absurd.json()) as { code: string }).code).toBe("validation_error");
  });

  it("serves a past version from its snapshot after an amendment is accepted", async () => {
    await acceptAmendment("AMD-DOC-001", ADD_PHOTOS);
    const active = await get("?format=md");
    expect(active.headers.get("content-disposition")).toBe('attachment; filename="meridian-charter-v1.1.0.md"');
    const activeText = await active.text();
    expect(activeText).toContain("- Charter version: 1.1.0");
    expect(activeText).toContain("(active version)");
    expect(activeText).toContain("`CTRL-PHOTOS` (evidence, declared-only): Photographs of the damage are on file before verification completes.");
    expect(activeText).toContain("Hallmark: amendment `AMD-DOC-001`, since v1.1.0, verifier: governance.lead, 2 evidence claims.");

    const past = await get("?format=md&version=1.0.0");
    expect(past.status).toBe(200);
    expect(past.headers.get("content-disposition")).toBe('attachment; filename="meridian-charter-v1.0.0.md"');
    expect(past.headers.get("x-meridian-canonical-sha256")).toBe(canonicalCharterHash(DEFAULT_PROCESS_CHARTER));
    const pastText = await past.text();
    expect(pastText).toContain("- Charter version: 1.0.0");
    expect(pastText).toContain("(not the active version)");
    expect(pastText).not.toContain("CTRL-PHOTOS");
    // The diagram and the canonical JSON of a past version depend on its charter alone.
    const before = await currentDossier("1.0.0");
    expect(await (await get("?format=bpmn&version=1.0.0")).text()).toBe(before.files[1].content);
    expect(verifyCanonicalFile(await (await get("?format=json&version=1.0.0")).text()).actual).toBe(canonicalCharterHash(DEFAULT_PROCESS_CHARTER));
  });

  it("keeps a hostile stored version string out of the response headers", async () => {
    const hostile = { ...structuredClone(DEFAULT_PROCESS_CHARTER), version: '1.0.0"\r\nX-Evil: 1\r\n\r\n<script>alert(1)</script>é' };
    vi.spyOn(meridian, "getCharter").mockResolvedValue(hostile);
    const res = await get("?format=md");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="meridian-charter-v[0-9A-Za-z._-]+\.md"$/);
    expect(res.headers.get("x-evil")).toBeNull();
    for (const [, value] of res.headers) expect(value).not.toMatch(/[\r\n<>]/);
    const body = await res.text();
    expect(body).not.toContain("<script>");
    expect(body.split("\n")[2]).toBe("- Charter version: 1.0.0\" X-Evil: 1 &lt;script&gt;alert(1)&lt;/script&gt;é");
  });

  it("maps an unexpected failure to an opaque 500", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    state.service = failingService("db password is hunter2");
    const res = await get("?format=md");
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain("hunter2");
    expect(JSON.parse(text)).toMatchObject({ code: "internal_error", error: "Internal server error" });
    expect(log).toHaveBeenCalledTimes(1);
  });
});

/* ───────────────────────────── POST /api/charter/dossier/publish ───────────────────────────── */

describe("POST /api/charter/dossier/publish", () => {
  const publish = async (body: unknown, headers: Record<string, string> = {}) => (await import("@/app/api/charter/dossier/publish/route")).POST(post("/api/charter/dossier/publish", body, headers));

  it("appends exactly one event holding the version, the stamp, the hashes and the byte counts, and nothing else", async () => {
    const dossier = await currentDossier();
    const before = (await deps.ledger.list()).length;
    const res = await publish({ publishedBy: "  governance.lead  " });
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { manifest: unknown; message: string };
    expect(body.manifest).toEqual(dossier.manifest);
    expect(body.message).toBe("Dossier for charter v1.0.0 recorded on the audit ledger as FINAL (no Fineness check fails). The ledger holds the file hashes, not the files.");

    const events = await deps.ledger.list();
    expect(events).toHaveLength(before + 1);
    const event = events.at(-1);
    expect(event).toMatchObject({ action: "charter.dossier.published", category: "compliance", mode: "human", actor: { type: "human", id: "governance.lead" }, ts: TEST_NOW.toISOString() });
    expect(event?.claimId).toBeUndefined();
    expect(event?.detail).toEqual({
      charterVersion: "1.0.0",
      canonicalSha256: dossier.canonicalSha256,
      stamp: "final",
      active: true,
      files: dossier.files.map((f) => ({ format: f.format, sha256: f.sha256, bytes: f.bytes })),
    });
    // Hashes, byte counts, a version and enumerated words only: no file content, no free text.
    for (const s of JSON.stringify(event?.detail).match(/"[^"]*"/g) ?? []) expect(s).toMatch(/^"([0-9a-f]{64}|[a-zA-Z0-9]+|\d+\.\d+\.\d+)"$/);
    expect(JSON.stringify(event?.detail).length).toBeLessThan(600);
    expect((await meridian.verifyLedger()).ok).toBe(true);
    // The hashes on the ledger are the hashes of what the export route serves.
    const { GET } = await import("@/app/api/charter/export/route");
    for (const file of (event?.detail as { files: { format: string; sha256: string; bytes: number }[] }).files) {
      const served = await (await GET(req(`/api/charter/export?format=${file.format}`))).text();
      expect(sha256Hex(served)).toBe(file.sha256);
      expect(Buffer.byteLength(served, "utf8")).toBe(file.bytes);
    }
  });

  it("is admin-guarded: no token, a wrong token or a cross-site request appends nothing", async () => {
    process.env.MERIDIAN_ADMIN_TOKEN = "tok";
    const missing = await publish({ publishedBy: "x" });
    expect(missing.status).toBe(401);
    expect(((await missing.json()) as { code: string }).code).toBe("unauthorized");
    expect((await publish({ publishedBy: "x" }, { authorization: "Bearer wrong" })).status).toBe(401);
    expect((await publish({ publishedBy: "x" }, { authorization: "Bearer tok", "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await publish({ publishedBy: "x" }, { authorization: "Bearer tok", origin: "https://evil.example" })).status).toBe(403);
    expect(await published()).toHaveLength(0);
    expect((await publish({ publishedBy: "x" }, { authorization: "Bearer tok" })).status).toBe(201);
    expect(await published()).toHaveLength(1);
  });

  it("runs the guard before it reads the body or the store", async () => {
    process.env.MERIDIAN_ADMIN_TOKEN = "tok";
    state.service = failingService();
    expect((await publish("not json")).status).toBe(401);
  });

  it("rejects a malformed request with 400 and appends nothing", async () => {
    const bad: [unknown, Record<string, string>?][] = [
      [{}],
      [{ publishedBy: "" }],
      [{ publishedBy: "   " }],
      [{ publishedBy: "x".repeat(121) }],
      [{ publishedBy: 7 }],
      [{ publishedBy: "x", version: "" }],
      [{ publishedBy: "x", version: "9".repeat(33) }],
      [{ publishedBy: "x", canonicalSha256: "abc" }],
      [{ publishedBy: "x", canonicalSha256: "A".repeat(64) }],
      [{ publishedBy: "x", manifest: { stamp: "final" } }],
      [{ publishedBy: "x", stamp: "final" }],
      ["{not json"],
      [{ publishedBy: "x" }, { "content-type": "text/plain" }],
    ];
    for (const [body, headers] of bad) {
      const res = await publish(body, headers);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe("validation_error");
    }
    expect(await published()).toHaveLength(0);
  });

  it("answers 404 for an unknown version and 409 when the reviewed hash is no longer the stored charter", async () => {
    const dossier = await currentDossier();
    const unknown = await publish({ publishedBy: "x", version: "7.0.0" });
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as { code: string }).code).toBe("not_found");

    const stale = await publish({ publishedBy: "x", canonicalSha256: "0".repeat(64) });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { code: string; error: string }).error).toContain("no longer matches the hash that was reviewed");
    expect(await published()).toHaveLength(0);

    // The reviewed hash still matching is accepted; after an at-rest edit the same request is refused.
    expect((await publish({ publishedBy: "x", version: "1.0.0", canonicalSha256: dossier.canonicalSha256 })).status).toBe(201);
    await editActiveAtRest((c) => {
      c.nodes[0].label = "FNOL intake (edited at rest)";
    });
    expect((await publish({ publishedBy: "x", version: "1.0.0", canonicalSha256: dossier.canonicalSha256 })).status).toBe(409);
    expect(await published()).toHaveLength(1);
  });

  it("publishes a draft as a draft, and a past version as not active", async () => {
    await acceptAmendment("AMD-DOC-001", ADD_PHOTOS);
    const past = await publish({ publishedBy: "records.clerk", version: "1.0.0" });
    expect(past.status).toBe(201);
    expect((await published()).at(-1)?.detail).toMatchObject({ charterVersion: "1.0.0", active: false, stamp: "final", canonicalSha256: canonicalCharterHash(DEFAULT_PROCESS_CHARTER) });

    await editActiveAtRest((c) => {
      c.nodes[5].controls[0].description = "Payouts above the straight-through limit may be approved automatically.";
    });
    const draft = await publish({ publishedBy: "records.clerk" });
    expect(draft.status).toBe(201);
    expect(((await draft.json()) as { message: string }).message).toContain("recorded on the audit ledger as DRAFT (1 Fineness check fails)");
    expect((await published()).at(-1)?.detail).toMatchObject({ charterVersion: "1.1.0", active: true, stamp: "draft" });
    expect((await meridian.verifyLedger()).ok).toBe(true);
  });

  it("does not change the charter, its versions or its amendments", async () => {
    const snapshot = async () => JSON.stringify([await meridian.getCharter(), await meridian.listCharterVersions(), await meridian.listAmendments()]);
    const before = await snapshot();
    expect((await publish({ publishedBy: "governance.lead" })).status).toBe(201);
    expect(await snapshot()).toBe(before);
  });

  it("exposes POST only", async () => {
    const mod = await import("@/app/api/charter/dossier/publish/route");
    expect(Object.keys(mod).sort()).toEqual(["POST", "dynamic", "runtime"]);
    expect(Object.keys(await import("@/app/api/charter/export/route")).sort()).toEqual(["GET", "dynamic", "runtime"]);
  });
});

/* ───────────────────────────── Reading publications back ───────────────────────────── */

describe("the publication record", () => {
  it("lists publications newest first and compares each with the files generated now", async () => {
    const { POST } = await import("@/app/api/charter/dossier/publish/route");
    await POST(post("/api/charter/dossier/publish", { publishedBy: "first.person" }));
    await POST(post("/api/charter/dossier/publish", { publishedBy: "second.person" }));
    let dossier = await currentDossier();
    let record = dossierPublications(await meridian.listAudit());
    expect(record.map((p) => p.publishedBy)).toEqual(["second.person", "first.person"]);
    expect(record.every((p) => publicationStanding(p, dossier.manifest) === "identical")).toBe(true);
    expect(record[0]).toMatchObject({ charterVersion: "1.0.0", stamp: "final", canonicalSha256: dossier.canonicalSha256, at: TEST_NOW.toISOString() });
    expect(record[0].seq).toBeGreaterThan(record[1].seq);

    // A new version: the old version's charter is unchanged, and its procedure now says it is not the active one.
    await acceptAmendment("AMD-DOC-001", ADD_PHOTOS);
    const past = await currentDossier("1.0.0");
    record = dossierPublications(await meridian.listAudit(), "1.0.0");
    expect(record).toHaveLength(2);
    expect(publicationStanding(record[0], past.manifest)).toBe("same_charter");
    expect(dossierPublications(await meridian.listAudit(), "1.1.0")).toEqual([]);

    // An at-rest edit of the published version's document shows as a different charter.
    await POST(post("/api/charter/dossier/publish", { publishedBy: "third.person" }));
    await editActiveAtRest((c) => {
      c.nodes[0].label = "FNOL intake (edited at rest)";
    });
    dossier = await currentDossier();
    record = dossierPublications(await meridian.listAudit(), "1.1.0");
    expect(record).toHaveLength(1);
    expect(publicationStanding(record[0], dossier.manifest)).toBe("different_charter");
  });

  it("skips ledger rows that do not have the recorded shape", async () => {
    await deps.ledger.append({ ts: TEST_NOW.toISOString(), actor: { type: "human", id: "x" }, action: DOSSIER_PUBLISHED_ACTION, category: "compliance", detail: { charterVersion: "1.0.0", stamp: "final" } });
    await deps.ledger.append({ ts: TEST_NOW.toISOString(), actor: { type: "human", id: "x" }, action: "charter.version.bumped", category: "workflow", detail: {} });
    expect(dossierPublications(await meridian.listAudit())).toEqual([]);
  });
});

/* ───────────────────────────── GET /api/charter/fineness ───────────────────────────── */

describe("GET /api/charter/fineness", () => {
  const get = async (query = "") => (await import("@/app/api/charter/fineness/route")).GET(req(`/api/charter/fineness${query}`));
  type Body = { activeVersion: string; isActive: boolean; report: FinenessReport; questions: Record<string, string> };

  it("returns every check with its status and subjects, the counts and the stamp, and no score", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Body;
    expect(body).toMatchObject({ activeVersion: "1.0.0", isActive: true, report: { charterVersion: "1.0.0", failed: 0, warned: 3, stamp: "final" } });
    expect(body.report.checks.map((c) => c.id)).toEqual([...FINENESS_CHECK_IDS]);
    expect(body.report.checks.filter((c) => c.status === "warn").map((c) => c.id)).toEqual(["structure.conditional_branches", "controls.declared_only", "controls.undeclared_gate_rules"]);
    expect(body.questions).toEqual(FINENESS_QUESTIONS);
    expect(Object.keys(body.report).sort()).toEqual(["charterVersion", "checks", "failed", "stamp", "warned"]);
    expect(JSON.stringify(body.report)).not.toMatch(/score|percent|%/i);
  });

  it("answers 404 for an unknown version and assesses a past version as a snapshot", async () => {
    const missing = await get("?version=9.9.9");
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { code: string }).code).toBe("not_found");
    expect((await get(`?version=${"1".repeat(33)}`)).status).toBe(400);

    await acceptAmendment("AMD-DOC-001", ADD_PHOTOS);
    const past = (await (await get("?version=1.0.0")).json()) as Body;
    expect(past).toMatchObject({ activeVersion: "1.1.0", isActive: false, report: { charterVersion: "1.0.0", stamp: "final" } });
    expect(past.report.checks.find((c) => c.id === "integrity.active_matches_snapshot")?.detail).toContain("Not the active document");
    const active = (await (await get()).json()) as Body;
    expect(active.report).toMatchObject({ charterVersion: "1.1.0", failed: 0, stamp: "final" });
    expect(active.report.checks.find((c) => c.id === "controls.declared_only")?.subjects).toContain("CTRL-PHOTOS");
  });

  it("reports an at-rest edit of the active charter as a failed integrity check and a draft stamp", async () => {
    await editActiveAtRest((c) => {
      c.nodes[5].controls[0].description = "Payouts above the straight-through limit may be approved automatically.";
    });
    const body = (await (await get()).json()) as Body;
    expect(body.report).toMatchObject({ failed: 1, stamp: "draft" });
    expect(body.report.checks.find((c) => c.id === "integrity.active_matches_snapshot")).toMatchObject({ status: "fail", subjects: ["v1.0.0: active document differs from its snapshot"] });
  });
});

/* ───────────────────────────── GET /api/charter/hallmarks ───────────────────────────── */

describe("GET /api/charter/hallmarks", () => {
  const get = async (query = "") => (await import("@/app/api/charter/hallmarks/route")).GET(req(`/api/charter/hallmarks${query}`));
  type Body = { charterVersion: string; activeVersion: string; isActive: boolean; hallmarks: Hallmark[]; warrants: StepWarrantRow[] };

  it("returns one unattested, labelled line per baseline control, and the step warrants", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    const body = (await res.json()) as Body;
    expect(body).toMatchObject({ charterVersion: "1.0.0", activeVersion: "1.0.0", isActive: true });
    expect(body.hallmarks).toHaveLength(15);
    for (const h of body.hallmarks) {
      expect(h).toMatchObject({ origin: "baseline", sinceVersion: "1.0.0", verifier: null, evidenceClaims: 0 });
      expect(["replayed", "declared_only"]).toContain(h.enforcement);
    }
    expect(body.hallmarks.filter((h) => h.enforcement === "replayed")).toHaveLength(9);
    expect(body.hallmarks.find((h) => h.controlId === CONTROL_IDS.ack15d)?.authority).toEqual({
      ref: "NAIC MDL-902 §6A",
      sourceUrl: "https://content.naic.org/sites/default/files/model-law-902.pdf",
      verification: "model_text",
    });
    expect(Object.fromEntries(body.warrants.map((w) => [w.step, w.warrant]))).toEqual({
      intake: "agent_under_gate",
      crm_open: "rule_automated",
      acknowledge: "agent",
      verify: "agent_under_gate",
      grade: "agent_under_gate",
      human_review: "human",
      decision_notice: "agent",
      payment: "rule_automated",
      crm_settle: "rule_automated",
      compliance_close: "agent",
    });
  });

  it("gives an amendment control its resolver and since-version, and answers 404 for an unknown version", async () => {
    await acceptAmendment("AMD-DOC-001", ADD_PHOTOS, "claims.director");
    const body = (await (await get()).json()) as Body;
    expect(body.hallmarks).toHaveLength(16);
    expect(body.hallmarks.find((h) => h.controlId === "CTRL-PHOTOS")).toEqual({
      controlId: "CTRL-PHOTOS",
      node: "verify",
      origin: "amendment",
      amendmentId: "AMD-DOC-001",
      amendmentSource: "human_correction",
      sinceVersion: "1.1.0",
      verifier: "claims.director",
      evidenceClaims: 2,
      enforcement: "declared_only",
    });
    expect(body.hallmarks.filter((h) => h.verifier === null)).toHaveLength(15);
    const past = (await (await get("?version=1.0.0")).json()) as Body;
    expect(past).toMatchObject({ charterVersion: "1.0.0", activeVersion: "1.1.0", isActive: false });
    expect(past.hallmarks).toHaveLength(15);
    expect((await get("?version=3.0.0")).status).toBe(404);
  });
});

/* ───────────────────────────── /insights/dossier ───────────────────────────── */

async function renderPage(params: Record<string, string | string[] | undefined> = {}): Promise<string> {
  const Page = (await import("@/app/insights/dossier/page")).default as (props: { searchParams: Promise<Record<string, string | string[] | undefined>> }) => Promise<ReactElement>;
  return renderToStaticMarkup(await Page({ searchParams: Promise.resolve(params) }));
}

/** Page text without stylesheets (CSS legitimately contains "%"). */
const withoutStyles = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, "");
const rowsOf = (html: string, tableClass: string): string[] => {
  const table = new RegExp(`<table class="table ${tableClass}">[\\s\\S]*?</table>`).exec(html)?.[0] ?? "";
  return table.match(/<tr[\s\S]*?<\/tr>/g) ?? [];
};

describe("/insights/dossier", () => {
  it("renders the frame, the stamp, the canonical hash and a download link per file", async () => {
    const html = await renderPage();
    const text = withoutStyles(html);
    expect(text).toContain("Charter Dossier");
    expect(html).toMatch(/<a[^>]*aria-current="page"[^>]*href="\/insights\/dossier"|<a[^>]*href="\/insights\/dossier"[^>]*aria-current="page"/);
    expect(text).toContain("Dossier for charter v1.0.0");
    expect(text).toContain(canonicalCharterHash(DEFAULT_PROCESS_CHARTER));
    expect(text).toContain("It identifies the content; it is not a signature.");
    const dossier = await currentDossier();
    for (const file of dossier.files) {
      expect(text).toContain(`href="/api/charter/export?format=${file.format}&amp;version=1.0.0"`);
      expect(text).toContain(`download="${file.filename}"`);
      expect(text).toContain(file.sha256);
      expect(text).toContain(`${file.bytes.toLocaleString("en-US")} bytes`);
    }
    expect(text).toContain("Final</span>");
    expect(text).toContain("No check fails; 3 checks warn.");
    expect(text).toContain("Publish this dossier");
    expect(text).toContain("No publication of this version is on the ledger.");
    expect(text).toContain("the active charter");
    // One version, one pill, marked current.
    expect(text).toMatch(/<a[^>]*class="pill badge-keepcase"[^>]*>v1\.0\.0 · active<\/a>/);
    expect(text.match(/class="pill badge-keepcase"/g)).toHaveLength(1);
  });

  it("lists every Fineness check with its result and never prints a score", async () => {
    const html = await renderPage();
    const text = withoutStyles(html);
    expect(text).toMatch(/<caption>Fineness Check for charter v1\.0\.0: 15 checks in 4 groups, each with its result and what it found\. This is the active charter\.<\/caption>/);
    const rows = rowsOf(text, "fc-table");
    // Header, four group rows, fifteen checks.
    expect(rows).toHaveLength(1 + 4 + 15);
    for (const id of FINENESS_CHECK_IDS) {
      expect(text).toContain(`<code class="mono fc-id">${id}</code>`);
      expect(text).toContain(FINENESS_QUESTIONS[id].replace(/'/g, "&#x27;"));
    }
    expect(rows.filter((r) => r.includes("Pass</span>"))).toHaveLength(12);
    expect(rows.filter((r) => r.includes("Warn</span>"))).toHaveLength(3);
    expect(rows.filter((r) => r.includes("Fail</span>"))).toHaveLength(0);
    for (const group of ["Structure", "Controls", "Provenance", "Integrity"]) expect(text).toContain(`<th colSpan="3" scope="rowgroup">${group}`);
    // Subjects of the three warnings are listed.
    expect(text).toContain("<li>grade → human_review</li>");
    expect(text).toContain(`<li>${CONTROL_IDS.payoutMath}</li>`);
    expect(text).toContain("<li>Claimant email differs from the policyholder email on file</li>");
    // No percentage anywhere on the page, and no score, rate or "k of 15" in the Fineness card.
    expect(text).not.toContain("%");
    const card = /<section class="card" id="fineness"[\s\S]*?<\/section>/.exec(text)?.[0] ?? "";
    expect(card).toContain("there is no score");
    expect(card).toContain("never added up into a score");
    expect(card.replace(/there is no score|never added up into a score/gi, "")).not.toMatch(/score|rating|out of/i);
    expect(card).not.toMatch(/\b\d+\s*\/\s*\d+\b|\b\d+ of 15\b/);
  });

  it("shows a hallmark line per control: unattested baseline, replayed or declared-only, authority from the registry", async () => {
    const text = withoutStyles(await renderPage());
    const rows = rowsOf(text, "hm-table").slice(1);
    expect(rows).toHaveLength(15);
    for (const row of rows) {
      expect(row).toContain("unattested (seeded baseline)");
      expect(row).toContain("Baseline");
      expect(row).toContain("v1.0.0");
      expect(row.includes("Replayed</span>") !== row.includes("Declared-only</span>")).toBe(true);
    }
    expect(rows.filter((r) => r.includes("Replayed</span>"))).toHaveLength(9);
    expect(rows.filter((r) => r.includes("Declared-only</span>"))).toHaveLength(6);
    const ack = rows.find((r) => r.includes(`>${CONTROL_IDS.ack15d}</code>`)) ?? "";
    expect(ack).toContain("NAIC MDL-902 §6A");
    expect(ack).toContain("registry entry, flag model_text");
    expect(ack).toContain('href="https://content.naic.org/sites/default/files/model-law-902.pdf"');
    expect(rows.find((r) => r.includes(`>${CONTROL_IDS.payoutMath}</code>`))).toContain("none cited");
    expect(text).toContain("15 controls on charter v1.0.0:");
    expect(text).toContain("9 replayed</span>");
    expect(text).toContain("6 declared-only</span>");
    expect(text).toContain("15 unattested</span>");
  });

  it("shows the Step Warrants table with the model tasks behind each label", async () => {
    const text = withoutStyles(await renderPage());
    const tables = text.match(/<table class="table hm-table">[\s\S]*?<\/table>/g) ?? [];
    expect(tables).toHaveLength(2);
    const rows = (tables[1].match(/<tr[\s\S]*?<\/tr>/g) ?? []).slice(1);
    expect(rows).toHaveLength(10);
    const warrantOf = (step: string) => /<span class="badge[^"]*">([^<]+)<\/span>/.exec(rows.find((r) => r.includes(`>${step}</code>`)) ?? "")?.[1];
    expect(warrantOf("human_review")).toBe("Human");
    expect(warrantOf("payment")).toBe("Rule-automated");
    expect(warrantOf("verify")).toBe("Agent, under the gate");
    expect(warrantOf("decision_notice")).toBe("Agent");
    expect(rows.find((r) => r.includes(">payment</code>"))).toContain("letter.opening.payment_confirmation");
    expect(rows.find((r) => r.includes(">verify</code>"))).toContain("claim.verify");
  });

  it("carries every caveat of the Dossier, the Fineness Check, the Hallmarks and the Warrants", async () => {
    const text = withoutStyles(await renderPage()).replace(/&#x27;|&rsquo;|’/g, "'");
    for (const caveat of [
      // F7
      "Generated; not legally reviewed.",
      "keep their <code class=\"mono\">needs_legal_review</code> flag",
      "Descriptive, not executable.",
      "The BPMN is structurally checked, not schema-validated.",
      "open it in a modeler before calling it interoperable",
      "A straight-through approval recorded by policy and a decision made by a person are one user task in the diagram.",
      "Six baseline controls and every control added by an amendment have no evaluator.",
      // F8
      "Passing means well-formed, not correct.",
      "never added up into a score",
      "A matched regulatory reference is not legal verification.",
      "Baseline controls are unattested.",
      "They do not catch someone who rewrites the active document and its snapshot together, and they do not make the pipeline fail closed",
      "Warrants describe today's wiring.",
      "nothing here proposes widening an agent's authority",
    ]) {
      expect(text, caveat).toContain(caveat);
    }
    expect(text.toLowerCase()).not.toContain("root cause");
    expect(text.toLowerCase()).not.toContain("happy path");
  });

  it("previews the procedure as text: the Markdown source is escaped, not rendered", async () => {
    const html = await renderPage();
    const pre = /<pre class="json-pre dz-preview"[^>]*>([\s\S]*?)<\/pre>/.exec(html)?.[1] ?? "";
    expect(pre.startsWith("# Claims Adjudication — Process Charter: procedure")).toBe(true);
    expect(pre).toContain("&gt; Generated; not legally reviewed.");
    expect(pre).toContain("## 12. Limits of this document");
    expect(pre).not.toMatch(/<[a-z]/i);
    expect(html).toMatch(/<pre class="json-pre dz-preview" tabindex="0" role="region" aria-label="Markdown source of the generated procedure">/);
  });

  it("shows a past version from its snapshot, with a pill per version and the amendment's resolver on the active one", async () => {
    await acceptAmendment("AMD-DOC-001", ADD_PHOTOS, "claims.director");
    const active = withoutStyles(await renderPage());
    expect(active).toContain("Dossier for charter v1.1.0");
    expect(active).toMatch(/<a[^>]*aria-current="page"[^>]*>v1\.1\.0 · active<\/a>/);
    expect(active).toMatch(/<a class="pill badge-keepcase" href="\/insights\/dossier\?version=1\.0\.0">v1\.0\.0<\/a>/);
    const photos = rowsOf(active, "hm-table").find((r) => r.includes(">CTRL-PHOTOS</code>")) ?? "";
    expect(photos).toContain('href="/charter#proposal-AMD-DOC-001"');
    expect(photos).toContain("from human corrections");
    expect(photos).toContain(">v1.1.0</span>");
    expect(photos).toContain('<span class="mono">claims.director</span>');
    expect(photos).toContain('<td class="num">2</td>');
    expect(photos).toContain("Declared-only</span>");
    expect(photos).not.toContain("unattested");

    const past = withoutStyles(await renderPage({ version: "1.0.0" }));
    expect(past).toContain("Dossier for charter v1.0.0");
    expect(past).toContain("a past version, read from its snapshot (the active charter is v1.1.0)");
    expect(past).toMatch(/<a[^>]*aria-current="page"[^>]*>v1\.0\.0<\/a>/);
    expect(past).toContain("This is a past version&#x27;s snapshot, so the active-document comparison does not apply to it.");
    expect(past).toContain('href="/api/charter/export?format=bpmn&amp;version=1.0.0"');
    expect(past).not.toContain("CTRL-PHOTOS");
    expect(rowsOf(past, "hm-table").slice(1)).toHaveLength(15);
  });

  it("falls back to the active charter for an unknown version, and says so", async () => {
    const text = withoutStyles(await renderPage({ version: '9.9.9"><script>alert(1)</script>' }));
    expect(text).toContain("was not found. Showing the active charter, v1.0.0, instead.");
    expect(text).toContain("9.9.9&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(text).not.toContain("<script>");
    expect(text).toContain("Dossier for charter v1.0.0");
    // An array-valued parameter uses its first value.
    expect(withoutStyles(await renderPage({ version: ["1.0.0", "2.0.0"] }))).not.toContain("was not found");
  });

  it("stamps the dossier draft after an at-rest edit of the active charter and shows the failing check", async () => {
    await editActiveAtRest((c) => {
      c.nodes[5].controls[0].description = "Payouts above the straight-through limit may be approved automatically.";
    });
    const text = withoutStyles(await renderPage());
    expect(text).toContain("Draft</span>");
    expect(text).toContain("1 check fails; 3 checks warn.");
    expect(text).toContain("Publish this draft");
    const failing = rowsOf(text, "fc-table").filter((r) => r.includes("Fail</span>"));
    expect(failing).toHaveLength(1);
    expect(failing[0]).toContain("integrity.active_matches_snapshot");
    expect(failing[0]).toContain("it was changed at rest, outside an amendment");
    expect(failing[0]).toContain('class="fc-fail"');
  });

  it("reads the publication record back from the ledger and compares it with the files generated now", async () => {
    const { POST } = await import("@/app/api/charter/dossier/publish/route");
    expect((await POST(post("/api/charter/dossier/publish", { publishedBy: "governance.lead" }))).status).toBe(201);
    const seq = (await published())[0].seq;
    const text = withoutStyles(await renderPage());
    expect(text).toContain(`Ledger event <span class="mono">#${seq}</span>`);
    expect(text).toContain("Matches</span>");
    expect(text).toContain("1 publication on the ledger for this version, newest first. The ledger holds hashes, not files.");
    expect(text).not.toContain("No publication of this version is on the ledger.");
  });

  it("shows the synthetic banner when the facade reports a cohort, and nothing when it does not", async () => {
    expect(withoutStyles(await renderPage())).not.toContain("Synthetic cohort");
    const cohort: CohortStatus = { loaded: true, generator: "proving-cohort/1", seed: 7, waves: 2, claims: 70, plantedEffects: ["3 reviews decided after the decision clock"] };
    vi.spyOn(meridian, "cohortStatus").mockResolvedValue(cohort);
    const text = withoutStyles(await renderPage());
    expect(text).toContain("Synthetic cohort");
    expect(text).toContain("seed 7");
    expect(text).toContain("3 reviews decided after the decision clock");
    expect(text).toContain("These views demonstrate the measurements; they are not findings.");
  });
});
