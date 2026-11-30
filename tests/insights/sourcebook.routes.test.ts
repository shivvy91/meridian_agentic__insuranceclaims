/**
 * Route handlers of the Sourcebook (WP7):
 *   GET|POST /api/sourcebook/sources, POST /api/sourcebook/samples, POST /api/sourcebook/sources/[id]/draft,
 *   GET /api/sourcebook/drafts[?sourceId=], POST /api/sourcebook/drafts/[id]/findings/[findingId]/file.
 *
 * The admin guard, request validation (JSON only, strict bodies) and status mapping run against a mocked facade;
 * the last block points the same handlers at a real service, because the 404/409/400 that matter are raised there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeInsightDeps } from "../helpers";
import { ConflictError, NotFoundError, ValidationError } from "@/core/errors";
import type { CharterAmendment, DraftingRun, SourceDocument } from "@/core/types";

const fake = {
  listSources: vi.fn(),
  addSource: vi.fn(),
  loadSampleSources: vi.fn(),
  draftFromSource: vi.fn(),
  listDraftingRuns: vi.fn(),
  fileFinding: vi.fn(),
};
const state = vi.hoisted(() => ({ service: undefined as unknown }));

// Keep the real runtime (the helpers build real services from it) and replace only the process singleton.
vi.mock("@/core/runtime", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/core/runtime")>()), getMeridian: () => state.service }));

const AT = "2026-11-30T12:00:00.000Z";
const TEXT = "A second adjuster must sign off on any payout above $2,500.";
const SOURCE: SourceDocument = { id: "SRC-001", title: "Desk rules", kind: "procedure", text: TEXT, chars: TEXT.length, sha256: "ab".repeat(32), addedBy: "process.analyst", addedAt: AT, synthetic: false };
const SAMPLE: SourceDocument = { ...SOURCE, id: "SRC-002", title: "Adjuster interview notes", kind: "interview_notes", synthetic: true };
const RUN: DraftingRun = {
  id: "DRF-001",
  sourceId: "SRC-001",
  sourceSha256: SOURCE.sha256,
  at: AT,
  requestedBy: "process.analyst",
  mode: "simulated",
  fallbackReason: "simulated_mode",
  charterVersion: "1.0.0",
  findings: [
    { id: "F-1", kind: "control", step: "human_review", statement: TEXT, quote: TEXT, start: 0, end: TEXT.length, controlKind: "four_eyes", status: "new" },
    { id: "F-2", kind: "control", step: "acknowledge", statement: "Acknowledge within 15 days.", quote: "Acknowledge within 15 days.", start: 0, end: 27, controlKind: "sla", status: "already_covered", coveredBy: "CTRL-ACK-15D" },
  ],
  rejected: [
    { reason: "quote_not_found", count: 0 },
    { reason: "ungrounded_number", count: 0 },
    { reason: "unsafe_text", count: 0 },
    { reason: "duplicate_in_run", count: 0 },
    { reason: "over_limit", count: 0 },
    { reason: "invalid_step", count: 1 },
  ],
  injectionSuspected: false,
  notes: [],
};
const PROPOSAL: CharterAmendment = {
  id: "AMD-SRC.HUMAN_REVIEW-001",
  createdAt: AT,
  source: "sourcebook",
  title: "Add a four-eyes control to Human review gate",
  description: TEXT,
  targetNode: "human_review",
  change: { kind: "add_control", node: "human_review", control: { id: "CTRL-SRC-001-1", kind: "four_eyes", description: TEXT } },
  evidenceClaimIds: [],
  status: "proposed",
  provenance: { sourceId: "SRC-001", sourceTitle: "Desk rules", sourceSha256: SOURCE.sha256, draftingRunId: "DRF-001", findingId: "F-1", quote: TEXT, start: 0, end: TEXT.length },
};

type Init = { body?: unknown; headers?: Record<string, string>; method?: string };
const req = (url: string, init: Init = {}) =>
  new Request(`http://localhost${url}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    body: init.body === undefined ? undefined : typeof init.body === "string" ? init.body : JSON.stringify(init.body),
    headers: { "content-type": "application/json", ...init.headers },
  });
const read = async (res: Response) => (await res.json()) as Record<string, unknown>;

async function getSources(query = "") {
  const { GET } = await import("@/app/api/sourcebook/sources/route");
  return GET(req(`/api/sourcebook/sources${query}`));
}
async function postSource(body?: unknown, headers?: Record<string, string>) {
  const { POST } = await import("@/app/api/sourcebook/sources/route");
  return POST(req("/api/sourcebook/sources", { method: "POST", body, headers }));
}
async function postSamples(body?: unknown, headers?: Record<string, string>) {
  const { POST } = await import("@/app/api/sourcebook/samples/route");
  return POST(req("/api/sourcebook/samples", { method: "POST", body, headers }));
}
async function postDraft(id: string, body?: unknown, headers?: Record<string, string>) {
  const { POST } = await import("@/app/api/sourcebook/sources/[id]/draft/route");
  return POST(req(`/api/sourcebook/sources/${encodeURIComponent(id)}/draft`, { method: "POST", body, headers }), { params: Promise.resolve({ id }) });
}
async function getDrafts(query = "") {
  const { GET } = await import("@/app/api/sourcebook/drafts/route");
  return GET(req(`/api/sourcebook/drafts${query}`));
}
async function postFile(id: string, findingId: string, body?: unknown, headers?: Record<string, string>) {
  const { POST } = await import("@/app/api/sourcebook/drafts/[id]/findings/[findingId]/file/route");
  return POST(req(`/api/sourcebook/drafts/${encodeURIComponent(id)}/findings/${encodeURIComponent(findingId)}/file`, { method: "POST", body, headers }), {
    params: Promise.resolve({ id, findingId }),
  });
}

const VALID_SOURCE = { title: "Desk rules", kind: "procedure", text: TEXT, addedBy: "process.analyst" };
const writesUntouched = () => {
  expect(fake.addSource).not.toHaveBeenCalled();
  expect(fake.loadSampleSources).not.toHaveBeenCalled();
  expect(fake.draftFromSource).not.toHaveBeenCalled();
  expect(fake.fileFinding).not.toHaveBeenCalled();
};

/** The four POST routes with a valid body each, for the checks every one of them must pass. */
const POSTS: [string, (body?: unknown, headers?: Record<string, string>) => Promise<Response>, unknown, number][] = [
  ["POST /api/sourcebook/sources", postSource, VALID_SOURCE, 201],
  ["POST /api/sourcebook/samples", postSamples, { addedBy: "process.analyst" }, 200],
  ["POST /api/sourcebook/sources/[id]/draft", (b, h) => postDraft("SRC-001", b, h), { requestedBy: "process.analyst" }, 201],
  ["POST /api/sourcebook/drafts/[id]/findings/[findingId]/file", (b, h) => postFile("DRF-001", "F-1", b, h), { proposedBy: "process.analyst" }, 201],
];

beforeEach(() => {
  for (const fn of Object.values(fake)) fn.mockReset();
  fake.listSources.mockResolvedValue([SOURCE, SAMPLE]);
  fake.addSource.mockResolvedValue(SOURCE);
  fake.loadSampleSources.mockResolvedValue([SOURCE, SAMPLE]);
  fake.draftFromSource.mockResolvedValue(RUN);
  fake.listDraftingRuns.mockResolvedValue([RUN]);
  fake.fileFinding.mockResolvedValue(PROPOSAL);
  state.service = fake;
  delete process.env.MERIDIAN_ADMIN_TOKEN;
});
afterEach(() => {
  delete process.env.MERIDIAN_ADMIN_TOKEN;
});

/* ───────────────────────────── Every POST ───────────────────────────── */

describe.each(POSTS)("%s", (_name, post, valid, okStatus) => {
  it("answers JSON with no-store on success", async () => {
    const res = await post(valid);
    expect(res.status).toBe(okStatus);
    expect(res.headers.get("content-type")).toMatch(/application\/json/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(typeof (await read(res)).message).toBe("string");
  });

  it("is admin-guarded: no token, a wrong token and a cross-site request never reach the service", async () => {
    process.env.MERIDIAN_ADMIN_TOKEN = "tok";
    const missing = await post(valid);
    expect(missing.status).toBe(401);
    expect((await read(missing)).code).toBe("unauthorized");
    expect((await post(valid, { authorization: "Bearer wrong" })).status).toBe(401);
    expect((await post(valid, { authorization: "Bearer tok", "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await post(valid, { authorization: "Bearer tok", origin: "https://evil.example" })).status).toBe(403);
    writesUntouched();
    expect((await post(valid, { authorization: "Bearer tok" })).status).toBe(okStatus);
  });

  it("rejects a cross-site request even when no token is configured", async () => {
    expect((await post(valid, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    writesUntouched();
  });

  it("takes JSON only: a form post, plain text and malformed JSON are 400", async () => {
    const form = new URLSearchParams(valid as Record<string, string>).toString();
    for (const [body, type] of [
      [form, "application/x-www-form-urlencoded"],
      [JSON.stringify(valid), "text/plain"],
      [JSON.stringify(valid), "multipart/form-data"],
      ["{not json", "application/json"],
    ]) {
      const res = await post(body, { "content-type": type });
      expect(res.status, type).toBe(400);
      expect((await read(res)).code).toBe("validation_error");
    }
    writesUntouched();
  });

  it("rejects an empty body, an array, and an unknown field with 400", async () => {
    for (const body of [undefined, [valid], { ...(valid as object), extra: true }, { ...(valid as object), synthetic: true }]) {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect((await read(res)).code).toBe("validation_error");
    }
    writesUntouched();
  });

  it("maps the service's errors: 400, 404, 409, and an opaque 500", async () => {
    const all = [fake.addSource, fake.loadSampleSources, fake.draftFromSource, fake.fileFinding];
    const failWith = (err: Error) => all.forEach((fn) => fn.mockRejectedValueOnce(err));

    failWith(new ValidationError("Invalid source document: text: text is required", [{ path: "text", message: "text is required" }]));
    const bad = await post(valid);
    expect(bad.status).toBe(400);
    expect(await read(bad)).toEqual({ error: "Invalid source document: text: text is required", code: "validation_error", issues: [{ path: "text", message: "text is required" }] });
    all.forEach((fn) => fn.mockReset());

    failWith(new NotFoundError("Drafting run DRF-404 not found"));
    const missing = await post(valid);
    expect(missing.status).toBe(404);
    expect(await read(missing)).toEqual({ error: "Drafting run DRF-404 not found", code: "not_found" });
    all.forEach((fn) => fn.mockReset());

    failWith(new ConflictError("Finding F-1 of DRF-001 is already filed as AMD-SRC.HUMAN_REVIEW-001"));
    const conflict = await post(valid);
    expect(conflict.status).toBe(409);
    expect((await read(conflict)).code).toBe("conflict");
    all.forEach((fn) => fn.mockReset());

    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    failWith(new Error("disk on fire at /var/secret/path"));
    const res = await post(valid);
    expect(res.status).toBe(500);
    const body = await read(res);
    expect(body.code).toBe("internal_error");
    expect(JSON.stringify(body)).not.toContain("secret");
    quiet.mockRestore();
  });
});

/* ───────────────────────────── Sources ───────────────────────────── */

describe("GET /api/sourcebook/sources", () => {
  it("lists the documents without their text, and without the admin guard", async () => {
    process.env.MERIDIAN_ADMIN_TOKEN = "tok";
    const res = await getSources();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await read(res);
    const { text: _a, ...first } = SOURCE;
    const { text: _b, ...second } = SAMPLE;
    expect(body).toEqual({ count: 2, sources: [first, second] });
    expect(JSON.stringify(body)).not.toContain("second adjuster");
    writesUntouched();
  });

  it("includes the text only when asked, and refuses any other include", async () => {
    expect(await read(await getSources("?include=text"))).toEqual({ count: 2, sources: [SOURCE, SAMPLE] });
    const bad = await getSources("?include=everything");
    expect(bad.status).toBe(400);
    expect((await read(bad)).code).toBe("validation_error");
  });

  it("answers an empty list on an empty store", async () => {
    fake.listSources.mockResolvedValue([]);
    expect(await read(await getSources())).toEqual({ count: 0, sources: [] });
  });
});

describe("POST /api/sourcebook/sources", () => {
  it("adds the document and answers 201 with its metadata, not its text", async () => {
    const res = await postSource({ ...VALID_SOURCE, title: "  Desk rules ", addedBy: " process.analyst " });
    expect(res.status).toBe(201);
    const body = await read(res);
    expect(body.source).toMatchObject({ id: "SRC-001", chars: TEXT.length, sha256: SOURCE.sha256, synthetic: false });
    expect(body.source).not.toHaveProperty("text");
    expect(body.message).toBe(`Source SRC-001 added (${TEXT.length} characters, sha256 abababababab). Nothing is drafted until you ask for it.`);
    expect(fake.addSource).toHaveBeenCalledTimes(1);
    // Exactly title, kind and text reach the service: a caller cannot mark a document synthetic.
    expect(fake.addSource).toHaveBeenCalledWith({ title: "Desk rules", kind: "procedure", text: TEXT }, "process.analyst");
  });

  it.each([
    ["a missing title", { ...VALID_SOURCE, title: undefined }],
    ["a blank title", { ...VALID_SOURCE, title: "  " }],
    ["a title over 120 characters", { ...VALID_SOURCE, title: "x".repeat(121) }],
    ["an unknown kind", { ...VALID_SOURCE, kind: "transcript" }],
    ["a missing kind", { ...VALID_SOURCE, kind: undefined }],
    ["empty text", { ...VALID_SOURCE, text: "" }],
    ["text that is not a string", { ...VALID_SOURCE, text: ["a", "b"] }],
    ["a missing addedBy", { ...VALID_SOURCE, addedBy: undefined }],
    ["a blank addedBy", { ...VALID_SOURCE, addedBy: " " }],
    ["a numeric addedBy", { ...VALID_SOURCE, addedBy: 7 }],
  ])("rejects %s with 400 before the service is called", async (_name, body) => {
    const res = await postSource(body);
    expect(res.status).toBe(400);
    expect((await read(res)).code).toBe("validation_error");
    writesUntouched();
  });

  it("rejects a body over the size limit with 400", async () => {
    const res = await postSource({ ...VALID_SOURCE, text: "x".repeat(300_000) });
    expect(res.status).toBe(400);
    writesUntouched();
  });
});

describe("POST /api/sourcebook/samples", () => {
  it("loads the samples and names them", async () => {
    const res = await postSamples({ addedBy: "process.analyst" });
    expect(res.status).toBe(200);
    const body = await read(res);
    expect((body.sources as { id: string }[]).map((s) => s.id)).toEqual(["SRC-001", "SRC-002"]);
    expect(JSON.stringify(body.sources)).not.toContain("second adjuster");
    expect(body.message).toBe("Sample sources on file: SRC-001, SRC-002. They are synthetic documents written for this repository.");
    expect(fake.loadSampleSources).toHaveBeenCalledWith("process.analyst");
  });
});

/* ───────────────────────────── Drafting ───────────────────────────── */

describe("POST /api/sourcebook/sources/[id]/draft", () => {
  it("drafts from the source and answers 201 with the run and a one-line result", async () => {
    const res = await postDraft("SRC-001", { requestedBy: " process.analyst " });
    expect(res.status).toBe(201);
    const body = await read(res);
    expect(body.run).toEqual(RUN);
    expect(body.message).toBe(
      "Drafting run DRF-001 from SRC-001: 2 findings kept (1 new, 1 already covered, 0 filed), 1 rejected by the checks; drafted by the rule-based extractor (simulated). Findings are drafts; nothing changed in the charter.",
    );
    expect(fake.draftFromSource).toHaveBeenCalledWith("SRC-001", "process.analyst");
  });

  it("says when the model drafted", async () => {
    fake.draftFromSource.mockResolvedValue({ ...RUN, mode: "llm", fallbackReason: undefined });
    expect(String((await read(await postDraft("SRC-001", { requestedBy: "x" }))).message)).toContain("drafted by the model.");
  });

  it.each([
    ["a blank requester", { requestedBy: "  " }],
    ["a numeric requester", { requestedBy: 7 }],
    ["an over-long requester", { requestedBy: "x".repeat(121) }],
    ["a source id in the body", { requestedBy: "x", sourceId: "SRC-002" }],
  ])("rejects %s with 400", async (_name, body) => {
    expect((await postDraft("SRC-001", body)).status).toBe(400);
    writesUntouched();
  });
});

describe("GET /api/sourcebook/drafts", () => {
  it("lists drafting runs, optionally for one source, without the admin guard and without document text", async () => {
    process.env.MERIDIAN_ADMIN_TOKEN = "tok";
    const all = await getDrafts();
    expect(all.status).toBe(200);
    // A quotation is a passage of the pasted document, so the open list carries neither it nor the statement
    // (tests/insights/review-security.routes.test.ts covers `?include=text`, which is behind the guard).
    const withoutText = { ...RUN, findings: RUN.findings.map(({ quote: _quote, statement: _statement, ...finding }) => finding) };
    expect(await read(all)).toEqual({ count: 1, runs: [withoutText] });
    expect(fake.listDraftingRuns).toHaveBeenLastCalledWith(undefined);
    await getDrafts("?sourceId=SRC-001");
    expect(fake.listDraftingRuns).toHaveBeenLastCalledWith("SRC-001");
    await getDrafts("?sourceId=%20%20");
    expect(fake.listDraftingRuns).toHaveBeenLastCalledWith(undefined);
    writesUntouched();
  });

  it("refuses an over-long sourceId and answers an empty list for an unknown one", async () => {
    expect((await getDrafts(`?sourceId=${"x".repeat(65)}`)).status).toBe(400);
    fake.listDraftingRuns.mockResolvedValue([]);
    expect(await read(await getDrafts("?sourceId=SRC-999"))).toEqual({ count: 0, runs: [] });
  });
});

/* ───────────────────────────── Filing ───────────────────────────── */

describe("POST /api/sourcebook/drafts/[id]/findings/[findingId]/file", () => {
  it("files the finding and answers 201 with the proposal", async () => {
    const res = await postFile("DRF-001", "F-1", { proposedBy: " process.analyst " });
    expect(res.status).toBe(201);
    const body = await read(res);
    expect(body.proposal).toEqual(PROPOSAL);
    expect(body.message).toBe(
      "Filed F-1 of DRF-001 as AMD-SRC.HUMAN_REVIEW-001. It is a proposal: a person must still accept or reject it on the Process Charter page, and an accepted control is declared only.",
    );
    expect(fake.fileFinding).toHaveBeenCalledWith("DRF-001", "F-1", "process.analyst");
  });

  it("does not echo ids from the path into the message", async () => {
    const res = await postFile("<script>alert(1)</script>", "F-1", { proposedBy: "x" });
    expect(JSON.stringify(await read(res))).not.toContain("<script>");
  });

  it.each([
    ["a blank proposer", { proposedBy: "" }],
    ["a missing proposer", { reviewer: "x" }],
    ["a status smuggled in", { proposedBy: "x", status: "accepted" }],
  ])("rejects %s with 400", async (_name, body) => {
    expect((await postFile("DRF-001", "F-1", body)).status).toBe(400);
    writesUntouched();
  });
});

/* ───────────────────────────── The same handlers on a real service ───────────────────────────── */

describe("against a real service", () => {
  it("runs the whole loop: add, draft, file, and the statuses the service raises", async () => {
    const { meridian } = makeInsightDeps();
    state.service = meridian;

    const added = await postSource({ title: "Desk rules", kind: "procedure", text: `${TEXT}\r\nIt is unclear who approves a reopened claim.`, addedBy: "process.analyst" });
    expect(added.status).toBe(201);
    const sourceId = ((await read(added)).source as { id: string }).id;
    expect(sourceId).toBe("SRC-001");

    const tooLong = await postSource({ title: "Long", kind: "procedure", text: "x".repeat(20_001), addedBy: "process.analyst" });
    expect(tooLong.status).toBe(400);
    expect(String((await read(tooLong)).error)).toContain("text is at most 20,000 characters");

    const samples = await postSamples({ addedBy: "process.analyst" });
    expect(((await read(samples)).sources as { id: string; synthetic: boolean }[]).map((s) => [s.id, s.synthetic])).toEqual([
      ["SRC-002", true],
      ["SRC-003", true],
    ]);
    expect(((await read(await getSources())).sources as unknown[]).length).toBe(3);

    expect((await postDraft("SRC-404", { requestedBy: "process.analyst" })).status).toBe(404);
    const drafted = await postDraft(sourceId, { requestedBy: "process.analyst" });
    expect(drafted.status).toBe(201);
    const run = (await read(drafted)).run as DraftingRun;
    expect(run.findings.map((f) => [f.id, f.kind, f.status])).toEqual([
      ["F-1", "control", "new"],
      ["F-2", "open_question", "new"],
    ]);
    expect(((await read(await getDrafts(`?sourceId=${sourceId}`))).runs as DraftingRun[]).map((r) => r.id)).toEqual([run.id]);
    expect((await read(await getDrafts("?sourceId=SRC-002"))).count).toBe(0);

    // Wrong kind: 400. Unknown ids: 404. First filing: 201. Second: 409.
    const wrongKind = await postFile(run.id, "F-2", { proposedBy: "process.analyst" });
    expect(wrongKind.status).toBe(400);
    expect(String((await read(wrongKind)).error)).toContain("only a control finding can be filed");
    expect((await postFile("DRF-404", "F-1", { proposedBy: "process.analyst" })).status).toBe(404);
    expect((await postFile(run.id, "F-404", { proposedBy: "process.analyst" })).status).toBe(404);

    const filed = await postFile(run.id, "F-1", { proposedBy: "process.analyst" });
    expect(filed.status).toBe(201);
    const proposal = (await read(filed)).proposal as CharterAmendment;
    expect(proposal).toMatchObject({ id: "AMD-SRC.HUMAN_REVIEW-001", source: "sourcebook", status: "proposed" });

    const twice = await postFile(run.id, "F-1", { proposedBy: "process.analyst" });
    expect(twice.status).toBe(409);
    expect(await read(twice)).toEqual({ error: "Finding F-1 of DRF-001 is already filed as AMD-SRC.HUMAN_REVIEW-001", code: "conflict" });

    // Nothing was accepted on the way.
    expect((await meridian.getCharter()).version).toBe("1.0.0");
    expect((await meridian.verifyLedger()).ok).toBe(true);
  });
});
