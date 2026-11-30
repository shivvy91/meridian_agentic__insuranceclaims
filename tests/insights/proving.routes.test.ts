/**
 * Route handlers of the Proving Run (WP4):
 *   POST /api/charter/amendments/[id]/proving-run, GET|POST /api/charter/proving-runs, POST /api/charter/impact-amendments.
 *
 * Request validation, the admin guard and status mapping run against a mocked facade; the last block points the
 * same handlers at a real service, because the 404/409/400 that matter are raised by the service, not the route.
 * The file also renders the amendment list and the proving-run panel to static markup (the two existing files this
 * package edits had no render test).
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TEST_NOW, makeInsightDeps, scenarioSubmission } from "../helpers";
import { DEFAULT_PROCESS_CHARTER, DEFAULT_ROUTING } from "@/agents/assayer/charter";
import { ConflictError, NotFoundError, ValidationError } from "@/core/errors";
import type { CharterAmendment, FinenessCheck, FinenessReport, ProcessCharter, ProvingRun } from "@/core/types";
import { AmendmentList } from "@/components/charter/AmendmentList";
import { HypotheticalFinenessList, ProvingRunHistory, ProvingRunPanel, WhatIfForm, assessHypothetical } from "@/components/insights/ProvingRunPanel";
import type { FinenessContext } from "@/insights/fineness";

const fake = {
  runProvingRun: vi.fn(),
  listProvingRuns: vi.fn(),
  proposeThresholdAmendment: vi.fn(),
  routingInForce: vi.fn(),
  getCharter: vi.fn(),
  listAmendments: vi.fn(),
};
const state = vi.hoisted(() => ({ service: undefined as unknown }));

// Keep the real runtime (the helpers build real services from it) and replace only the process singleton.
vi.mock("@/core/runtime", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/core/runtime")>()), getMeridian: () => state.service }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, refresh: () => undefined, replace: () => undefined, back: () => undefined, prefetch: () => undefined }),
  usePathname: () => "/charter",
}));

const LIMIT = "routing.autoApproveLimitCents";
const AT = "2026-11-30T12:00:00.000Z";

const RUN: ProvingRun = {
  id: "PRV-007",
  at: AT,
  requestedBy: "governance.lead",
  scenario: { kind: "what_if", key: LIMIT, to: 250_000 },
  charterVersion: "1.0.0",
  change: { kind: "adjust_threshold", key: LIMIT, from: 500_000, to: 250_000 },
  measurable: true,
  population: { claims: 14, replayed: 12, notReplayable: 1, baselineMismatch: 1 },
  straightThrough: { before: { hits: 5, n: 12 }, after: { hits: 3, n: 12 } },
  flippedCount: 2,
  flipped: [
    { claimId: "CLM-2026-000003", charterVersion: "1.0.0", addedReasons: ["Payout $2,680.00 exceeds straight-through limit $2,500.00"], payoutCents: 268_000, fraudScore: 0, gradeScore: 99 },
    { claimId: "CLM-2026-000009", charterVersion: "1.0.0", addedReasons: ["Payout $4,100.00 exceeds straight-through limit $2,500.00"], payoutCents: 410_000, fraudScore: 0.1, gradeScore: 93 },
  ],
  synthetic: { hits: 7, n: 12 },
  notes: ["Replays routing only: which claims would have waited for a person, not what that person would have decided.", "Small sample: 12 claims replayed. Shares are counts; a percentage is added only from 30."],
};

const NOT_MEASURABLE_RUN: ProvingRun = {
  ...RUN,
  id: "PRV-008",
  scenario: { kind: "amendment", amendmentId: "AMD-BETTERMENT_REMOVED-001" },
  change: { kind: "add_control", node: "verify", control: { id: "CTRL-BETTERMENT-CHECK", kind: "evidence", description: "Detect betterment." } },
  measurable: false,
  notMeasurableReason: "Control CTRL-BETTERMENT-CHECK on step verify has no evaluator: cannot be measured by replay.",
  population: { claims: 14, replayed: 0, notReplayable: 0, baselineMismatch: 0 },
  straightThrough: { before: { hits: 0, n: 0 }, after: { hits: 0, n: 0 } },
  flippedCount: 0,
  flipped: [],
  synthetic: { hits: 0, n: 0 },
  notes: ["A declared control changes the charter document, not the routing rules, so replay has nothing to compare. This is not a finding that no claim would be affected."],
};

const PROPOSAL: CharterAmendment = {
  id: "AMD-WIF.AUTO_APPROVE_LIMIT-001",
  createdAt: AT,
  source: "impact_study",
  title: "Lower the straight-through payout limit",
  description: "Impact study: straight-through payout limit $5,000.00 → $2,500.00.",
  targetNode: "grade",
  change: { kind: "adjust_threshold", key: LIMIT, from: 500_000, to: 250_000 },
  evidenceClaimIds: [],
  status: "proposed",
  provingRunId: "PRV-007",
};

const ROUTING = { operator: { ...DEFAULT_ROUTING }, effective: { ...DEFAULT_ROUTING }, charterVersion: "1.0.0" };

type Init = { body?: unknown; headers?: Record<string, string>; method?: string };
const req = (url: string, init: Init = {}) =>
  new Request(`http://localhost${url}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    body: init.body === undefined ? undefined : typeof init.body === "string" ? init.body : JSON.stringify(init.body),
    headers: { "content-type": "application/json", ...init.headers },
  });
const read = async (res: Response) => (await res.json()) as Record<string, unknown>;

async function postAmendmentRun(id: string, body?: unknown, headers?: Record<string, string>) {
  const { POST } = await import("@/app/api/charter/amendments/[id]/proving-run/route");
  return POST(req(`/api/charter/amendments/${encodeURIComponent(id)}/proving-run`, { method: "POST", body, headers }), { params: Promise.resolve({ id }) });
}
async function postWhatIf(body?: unknown, headers?: Record<string, string>) {
  const { POST } = await import("@/app/api/charter/proving-runs/route");
  return POST(req("/api/charter/proving-runs", { method: "POST", body, headers }));
}
async function getRuns() {
  const { GET } = await import("@/app/api/charter/proving-runs/route");
  return GET();
}
async function postImpact(body?: unknown, headers?: Record<string, string>) {
  const { POST } = await import("@/app/api/charter/impact-amendments/route");
  return POST(req("/api/charter/impact-amendments", { method: "POST", body, headers }));
}

const facadeUntouched = () => {
  expect(fake.runProvingRun).not.toHaveBeenCalled();
  expect(fake.proposeThresholdAmendment).not.toHaveBeenCalled();
};

beforeEach(() => {
  for (const fn of Object.values(fake)) fn.mockReset();
  fake.runProvingRun.mockResolvedValue(RUN);
  fake.listProvingRuns.mockResolvedValue([RUN]);
  fake.proposeThresholdAmendment.mockResolvedValue(PROPOSAL);
  fake.routingInForce.mockResolvedValue(ROUTING);
  fake.getCharter.mockResolvedValue(structuredClone(DEFAULT_PROCESS_CHARTER));
  fake.listAmendments.mockResolvedValue([]);
  state.service = fake;
  delete process.env.MERIDIAN_ADMIN_TOKEN;
});
afterEach(() => {
  delete process.env.MERIDIAN_ADMIN_TOKEN;
});

/* ───────────────────────────── POST /api/charter/amendments/[id]/proving-run ───────────────────────────── */

describe("POST /api/charter/amendments/[id]/proving-run", () => {
  it("replays the amendment and answers 201 with the run and a one-line result", async () => {
    const res = await postAmendmentRun("AMD-DUTIES_AFTER_LOSS-001", { requestedBy: "  governance.lead " });
    expect(res.status).toBe(201);
    expect(res.headers.get("content-type")).toMatch(/application\/json/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await read(res);
    expect(body.run).toEqual(RUN);
    expect(body.message).toBe(
      "Proving run PRV-007 recorded. 2 of 5 straight-through claims would have been routed to a person: straight-through 5 of 12 before, 3 of 12 after (12 of 14 claims replayed, 1 excluded as baseline mismatch).",
    );
    expect(fake.runProvingRun).toHaveBeenCalledTimes(1);
    expect(fake.runProvingRun).toHaveBeenCalledWith({ kind: "amendment", amendmentId: "AMD-DUTIES_AFTER_LOSS-001" }, "governance.lead");
  });

  it("says 'not measurable' with the reason instead of printing zeros", async () => {
    fake.runProvingRun.mockResolvedValue(NOT_MEASURABLE_RUN);
    const body = await read(await postAmendmentRun("AMD-BETTERMENT_REMOVED-001", { requestedBy: "governance.lead" }));
    expect(body.message).toBe("Proving run PRV-008 recorded. Not measurable. Control CTRL-BETTERMENT-CHECK on step verify has no evaluator: cannot be measured by replay.");
    expect(String(body.message)).not.toMatch(/0 of 0|0 affected/);
  });

  it("is admin-guarded: no token, a wrong token and a cross-site request never reach the service", async () => {
    process.env.MERIDIAN_ADMIN_TOKEN = "tok";
    const missing = await postAmendmentRun("AMD-A-001", { requestedBy: "x" });
    expect(missing.status).toBe(401);
    expect((await read(missing)).code).toBe("unauthorized");
    expect((await postAmendmentRun("AMD-A-001", { requestedBy: "x" }, { authorization: "Bearer wrong" })).status).toBe(401);
    expect((await postAmendmentRun("AMD-A-001", { requestedBy: "x" }, { authorization: "Bearer tok", "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await postAmendmentRun("AMD-A-001", { requestedBy: "x" }, { authorization: "Bearer tok", origin: "https://evil.example" })).status).toBe(403);
    facadeUntouched();
    expect((await postAmendmentRun("AMD-A-001", { requestedBy: "x" }, { authorization: "Bearer tok" })).status).toBe(201);
  });

  it("maps an unknown amendment to 404 and a resolved one to 409", async () => {
    fake.runProvingRun.mockRejectedValueOnce(new NotFoundError("Charter amendment AMD-NOPE-001 not found"));
    const notFound = await postAmendmentRun("AMD-NOPE-001", { requestedBy: "x" });
    expect(notFound.status).toBe(404);
    expect(await read(notFound)).toEqual({ error: "Charter amendment AMD-NOPE-001 not found", code: "not_found" });

    fake.runProvingRun.mockRejectedValueOnce(new ConflictError("Charter amendment AMD-A-001 is already accepted; a proving run replays a change that is still proposed"));
    const conflict = await postAmendmentRun("AMD-A-001", { requestedBy: "x" });
    expect(conflict.status).toBe(409);
    expect((await read(conflict)).code).toBe("conflict");
  });

  it.each([
    ["no body", undefined],
    ["a blank requester", { requestedBy: "   " }],
    ["a numeric requester", { requestedBy: 7 }],
    ["an over-long requester", { requestedBy: "x".repeat(121) }],
    ["an unknown field", { requestedBy: "x", to: 1 }],
    ["an array body", ["x"]],
  ])("rejects %s with 400 before the service is called", async (_name, body) => {
    const res = await postAmendmentRun("AMD-A-001", body);
    expect(res.status).toBe(400);
    expect((await read(res)).code).toBe("validation_error");
    facadeUntouched();
  });

  it("rejects malformed JSON and a non-JSON content type with 400, and hides unexpected errors behind an opaque 500", async () => {
    expect((await postAmendmentRun("AMD-A-001", "{not json")).status).toBe(400);
    expect((await postAmendmentRun("AMD-A-001", JSON.stringify({ requestedBy: "x" }), { "content-type": "text/plain" })).status).toBe(400);
    facadeUntouched();

    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    fake.runProvingRun.mockRejectedValueOnce(new Error("disk on fire at /var/secret/path"));
    const res = await postAmendmentRun("AMD-A-001", { requestedBy: "x" });
    expect(res.status).toBe(500);
    const body = await read(res);
    expect(body.code).toBe("internal_error");
    expect(JSON.stringify(body)).not.toContain("secret");
    quiet.mockRestore();
  });
});

/* ───────────────────────────── GET|POST /api/charter/proving-runs ───────────────────────────── */

describe("GET /api/charter/proving-runs", () => {
  it("lists the recorded runs with the routing in force, without the admin guard", async () => {
    process.env.MERIDIAN_ADMIN_TOKEN = "tok";
    const res = await getRuns();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await read(res)).toEqual({ count: 1, routing: ROUTING, runs: [RUN] });
    facadeUntouched();
  });

  it("answers an empty list on an empty store", async () => {
    fake.listProvingRuns.mockResolvedValue([]);
    expect(await read(await getRuns())).toMatchObject({ count: 0, runs: [] });
  });
});

describe("POST /api/charter/proving-runs", () => {
  it("records a what-if run and answers 201", async () => {
    const res = await postWhatIf({ key: LIMIT, to: 250_000, requestedBy: "governance.lead" });
    expect(res.status).toBe(201);
    expect((await read(res)).run).toEqual(RUN);
    expect(fake.runProvingRun).toHaveBeenCalledWith({ kind: "what_if", key: LIMIT, to: 250_000 }, "governance.lead");
    expect(fake.proposeThresholdAmendment).not.toHaveBeenCalled();
  });

  it.each([
    ["an unknown key", { key: "routing.mode", to: 1, requestedBy: "x" }],
    ["a missing key", { to: 1, requestedBy: "x" }],
    ["a string value", { key: LIMIT, to: "2500", requestedBy: "x" }],
    ["a missing value", { key: LIMIT, requestedBy: "x" }],
    ["a null value", { key: LIMIT, to: null, requestedBy: "x" }],
    ["'value' instead of 'to'", { key: LIMIT, value: 250_000, requestedBy: "x" }],
    ["a missing requester", { key: LIMIT, to: 250_000 }],
    ["an amendment scenario smuggled in", { kind: "amendment", amendmentId: "AMD-A-001", key: LIMIT, to: 1, requestedBy: "x" }],
  ])("rejects %s with 400 before anything is recorded", async (_name, body) => {
    const res = await postWhatIf(body);
    expect(res.status).toBe(400);
    expect((await read(res)).code).toBe("validation_error");
    facadeUntouched();
  });

  it("maps the service's ValidationError (an out-of-range value) to 400 with its issues", async () => {
    fake.runProvingRun.mockRejectedValueOnce(new ValidationError("Threshold routing.maxFraudScore cannot be set to 7", [{ path: "change.to", message: "out of range" }]));
    const res = await postWhatIf({ key: "routing.maxFraudScore", to: 7, requestedBy: "x" });
    expect(res.status).toBe(400);
    expect(await read(res)).toEqual({ error: "Threshold routing.maxFraudScore cannot be set to 7", code: "validation_error", issues: [{ path: "change.to", message: "out of range" }] });
  });

  it("is admin-guarded", async () => {
    process.env.MERIDIAN_ADMIN_TOKEN = "tok";
    expect((await postWhatIf({ key: LIMIT, to: 250_000, requestedBy: "x" })).status).toBe(401);
    expect((await postWhatIf({ key: LIMIT, to: 250_000, requestedBy: "x" }, { authorization: "Bearer tok", "sec-fetch-site": "same-site" })).status).toBe(403);
    facadeUntouched();
    expect((await postWhatIf({ key: LIMIT, to: 250_000, requestedBy: "x" }, { authorization: "Bearer tok" })).status).toBe(201);
  });
});

/* ───────────────────────────── POST /api/charter/impact-amendments ───────────────────────────── */

describe("POST /api/charter/impact-amendments", () => {
  it("records the what-if first when no run is named, then files the proposal with it", async () => {
    const res = await postImpact({ key: LIMIT, to: 250_000, proposedBy: " governance.lead " });
    expect(res.status).toBe(201);
    const body = await read(res);
    expect(body.proposal).toEqual(PROPOSAL);
    expect(body.run).toEqual(RUN);
    expect(body.message).toBe("Filed AMD-WIF.AUTO_APPROVE_LIMIT-001 with proving run PRV-007. It is a proposal: a person must still accept or reject it on the Process Charter page.");
    expect(fake.runProvingRun).toHaveBeenCalledWith({ kind: "what_if", key: LIMIT, to: 250_000 }, "governance.lead");
    expect(fake.proposeThresholdAmendment).toHaveBeenCalledWith({ key: LIMIT, to: 250_000, proposedBy: "governance.lead", provingRunId: "PRV-007" });
    expect(fake.runProvingRun.mock.invocationCallOrder[0]).toBeLessThan(fake.proposeThresholdAmendment.mock.invocationCallOrder[0]);
  });

  it("files with a run that is already on record without replaying again", async () => {
    const res = await postImpact({ key: LIMIT, to: 250_000, proposedBy: "governance.lead", provingRunId: "PRV-007" });
    expect(res.status).toBe(201);
    expect(await read(res)).not.toHaveProperty("run");
    expect(fake.runProvingRun).not.toHaveBeenCalled();
    expect(fake.proposeThresholdAmendment).toHaveBeenCalledWith({ key: LIMIT, to: 250_000, proposedBy: "governance.lead", provingRunId: "PRV-007" });
  });

  it.each([
    ["the limit already in force", LIMIT, 500_000],
    ["a looser limit", LIMIT, 900_000],
    ["a looser fraud ceiling", "routing.maxFraudScore", 0.5],
    ["a looser minimum grade", "routing.minGradeScore", 60],
    ["an out-of-range fraud ceiling", "routing.maxFraudScore", -1],
    ["fractional cents", LIMIT, 1234.5],
  ])("refuses %s with 400 and records no run", async (_name, key, to) => {
    const res = await postImpact({ key, to, proposedBy: "governance.lead" });
    expect(res.status).toBe(400);
    expect((await read(res)).code).toBe("validation_error");
    facadeUntouched();
  });

  it("refuses a change that is already awaiting a decision with 409 and records no run", async () => {
    fake.listAmendments.mockResolvedValue([PROPOSAL]);
    const res = await postImpact({ key: LIMIT, to: 250_000, proposedBy: "governance.lead" });
    expect(res.status).toBe(409);
    expect((await read(res)).error).toBe("AMD-WIF.AUTO_APPROVE_LIMIT-001 already proposes routing.autoApproveLimitCents at $2,500.00 and is awaiting a decision");
    facadeUntouched();

    // A resolved proposal for the same change does not block a new one.
    fake.listAmendments.mockResolvedValue([{ ...PROPOSAL, status: "rejected" }]);
    expect((await postImpact({ key: LIMIT, to: 250_000, proposedBy: "governance.lead" })).status).toBe(201);
  });

  it("maps the service's errors: 404 for an unknown run, 409 for a stale one, 400 for a mismatched one", async () => {
    fake.proposeThresholdAmendment.mockRejectedValueOnce(new NotFoundError("Proving run PRV-999 not found"));
    expect((await postImpact({ key: LIMIT, to: 250_000, proposedBy: "x", provingRunId: "PRV-999" })).status).toBe(404);
    fake.proposeThresholdAmendment.mockRejectedValueOnce(new ConflictError("Proving run PRV-001 was computed against charter v1.0.0"));
    expect((await postImpact({ key: LIMIT, to: 250_000, proposedBy: "x", provingRunId: "PRV-001" })).status).toBe(409);
    fake.proposeThresholdAmendment.mockRejectedValueOnce(new ValidationError("Proving run PRV-001 replayed a different change"));
    expect((await postImpact({ key: LIMIT, to: 250_000, proposedBy: "x", provingRunId: "PRV-001" })).status).toBe(400);
  });

  it.each([
    ["no body", undefined],
    ["an unknown key", { key: "routing.mode", to: 1, proposedBy: "x" }],
    ["a string value", { key: LIMIT, to: "250000", proposedBy: "x" }],
    ["a blank proposer", { key: LIMIT, to: 250_000, proposedBy: " " }],
    ["a missing proposer", { key: LIMIT, to: 250_000 }],
    ["a status field (filing cannot accept)", { key: LIMIT, to: 250_000, proposedBy: "x", status: "accepted" }],
    ["a blank run id", { key: LIMIT, to: 250_000, proposedBy: "x", provingRunId: "" }],
  ])("rejects %s with 400", async (_name, body) => {
    const res = await postImpact(body);
    expect(res.status).toBe(400);
    expect((await read(res)).code).toBe("validation_error");
    facadeUntouched();
  });

  it("is admin-guarded", async () => {
    process.env.MERIDIAN_ADMIN_TOKEN = "tok";
    expect((await postImpact({ key: LIMIT, to: 250_000, proposedBy: "x" })).status).toBe(401);
    expect((await postImpact({ key: LIMIT, to: 250_000, proposedBy: "x" }, { authorization: "Bearer tok", origin: "https://evil.example" })).status).toBe(403);
    facadeUntouched();
    expect(fake.routingInForce).not.toHaveBeenCalled();
    expect((await postImpact({ key: LIMIT, to: 250_000, proposedBy: "x" }, { authorization: "Bearer tok" })).status).toBe(201);
  });
});

/* ───────────────────────────── The same handlers on a real service ───────────────────────────── */

describe("proving-run routes against a real service", () => {
  it("record, file, replay the filed amendment, accept through the existing route, and map the service's own errors", async () => {
    const { meridian, deps } = makeInsightDeps();
    state.service = meridian;
    const straight = await meridian.submitClaim(scenarioSubmission("clean-auto", TEST_NOW));

    // 400: bad key and bad value never record anything.
    expect((await postWhatIf({ key: "routing.autoApprove", to: 1, requestedBy: "x" })).status).toBe(400);
    expect((await postWhatIf({ key: "routing.maxFraudScore", to: 4, requestedBy: "x" })).status).toBe(400);
    expect((await postWhatIf({ key: LIMIT, to: -5, requestedBy: "x" })).status).toBe(400);
    expect(await meridian.listProvingRuns()).toEqual([]);

    // 404 for an unknown amendment.
    const unknown = await postAmendmentRun("AMD-NOPE-001", { requestedBy: "governance.lead" });
    expect(unknown.status).toBe(404);
    expect((await read(unknown)).code).toBe("not_found");

    // What-if recorded; the filing route then records its own run and files with it.
    const recorded = await read(await postWhatIf({ key: LIMIT, to: 250_000, requestedBy: "governance.lead" }));
    expect(recorded.run).toMatchObject({ id: "PRV-001", flippedCount: 1, flipped: [{ claimId: straight.id }] });
    const filed = await postImpact({ key: LIMIT, to: 250_000, proposedBy: "governance.lead" });
    expect(filed.status).toBe(201);
    const proposal = (await read(filed)).proposal as CharterAmendment;
    expect(proposal).toMatchObject({ id: "AMD-WIF.AUTO_APPROVE_LIMIT-001", source: "impact_study", status: "proposed", provingRunId: "PRV-002" });
    // Filing the same change twice is a 409, and no third run is recorded for it.
    expect((await postImpact({ key: LIMIT, to: 250_000, proposedBy: "governance.lead" })).status).toBe(409);
    expect((await meridian.listProvingRuns()).map((r) => r.id)).toEqual(["PRV-002", "PRV-001"]);
    // A loosening is a 400 and records nothing.
    expect((await postImpact({ key: LIMIT, to: 900_000, proposedBy: "governance.lead" })).status).toBe(400);
    expect(await meridian.listProvingRuns()).toHaveLength(2);

    // The amendment route replays the filed amendment.
    const replay = await postAmendmentRun(proposal.id, { requestedBy: "governance.lead" });
    expect(replay.status).toBe(201);
    expect((await read(replay)).run).toMatchObject({ id: "PRV-003", scenario: { kind: "amendment", amendmentId: proposal.id }, flippedCount: 1, evidence: { claims: 0, flipped: 0, alreadyGated: 0 } });

    // Accept through the existing route: the citation names the newest run for the amendment.
    const { POST: resolve } = await import("@/app/api/charter/amendments/[id]/route");
    const accepted = await resolve(req(`/api/charter/amendments/${proposal.id}`, { body: { status: "accepted", reviewer: "governance.lead" } }), { params: Promise.resolve({ id: proposal.id }) });
    expect(accepted.status).toBe(200);
    const cited = (await deps.ledger.list()).filter((e) => e.action === "charter.amendment.proving_cited");
    expect(cited.map((e) => e.detail.provingRunId)).toEqual(["PRV-003"]);
    expect((await meridian.getCharter()).version).toBe("1.1.0");

    // 409: a resolved amendment cannot be replayed.
    const resolved = await postAmendmentRun(proposal.id, { requestedBy: "governance.lead" });
    expect(resolved.status).toBe(409);
    expect((await read(resolved)).code).toBe("conflict");
    expect((await deps.ledger.verify()).ok).toBe(true);
  });
});

/* ───────────────────────────── Static render: the amendment list and the panel ───────────────────────────── */

const html = (el: ReturnType<typeof createElement>) => renderToStaticMarkup(el);
const withoutStyles = (markup: string) => markup.replace(/<style[\s\S]*?<\/style>/g, "");

describe("AmendmentList with proving runs", () => {
  const charter = structuredClone(DEFAULT_PROCESS_CHARTER);
  const fromCorrections: CharterAmendment = {
    id: "AMD-BETTERMENT_REMOVED-001",
    createdAt: AT,
    source: "human_correction",
    title: "Detect betterment in estimates",
    description: "Adjusters removed betterment on 1 claim.",
    targetNode: "verify",
    change: { kind: "add_control", node: "verify", control: { id: "CTRL-BETTERMENT-CHECK", kind: "evidence", description: "Detect betterment." } },
    evidenceClaimIds: ["CLM-2026-000002"],
    status: "proposed",
  };

  it("labels each of the four origins by its own name", () => {
    const sources = ["human_correction", "conformance_pattern", "impact_study", "sourcebook"] as const;
    const proposals = sources.map((source, i): CharterAmendment => ({ ...fromCorrections, id: `AMD-X-00${i}`, source }));
    const out = withoutStyles(html(createElement(AmendmentList, { proposals, charter, provingRuns: [] })));
    for (const label of ["From human corrections", "From conformance pattern", "From impact study", "From Sourcebook"]) expect(out.split(label)).toHaveLength(2);
  });

  it("shows 'No proving run on file' and the run button on a proposed amendment without a run", () => {
    const out = withoutStyles(html(createElement(AmendmentList, { proposals: [fromCorrections], charter, provingRuns: [RUN] })));
    expect(out).toContain("No proving run on file");
    expect(out).toMatch(/<button[^>]*>Run proving run<\/button>/);
    expect(out).toContain("Accept");
    expect(out).toContain('href="/claims/CLM-2026-000002"');
  });

  it("shows the latest run of a proposed amendment: counts as 'k of n', added reasons, claim links, and a re-run button", () => {
    const older: ProvingRun = { ...RUN, id: "PRV-002", scenario: { kind: "amendment", amendmentId: PROPOSAL.id }, flippedCount: 9, flipped: [] };
    const out = withoutStyles(html(createElement(AmendmentList, { proposals: [PROPOSAL, fromCorrections], charter, provingRuns: [older, RUN, NOT_MEASURABLE_RUN] })));
    // PRV-007 (the what-if it was filed with) is newer than PRV-002.
    expect(out).toContain("PRV-007");
    expect(out).not.toContain("PRV-002");
    expect(out).toContain("2 of 5");
    expect(out).toContain("5 of 12");
    expect(out).toContain("3 of 12");
    expect(out).toContain("12 of 14");
    expect(out).toContain("Payout $2,680.00 exceeds straight-through limit $2,500.00");
    expect(out).toContain('href="/claims/CLM-2026-000003"');
    expect(out).toContain('href="/claims/CLM-2026-000009"');
    expect(out).toMatch(/<button[^>]*>Run proving run again<\/button>/);
    expect(out).not.toContain("%");
    // The add_control amendment shows its own run: not measurable, with the reason and no zero counts.
    expect(out).toContain("PRV-008");
    expect(out).toContain("Not measurable");
    expect(out).toContain("no evaluator: cannot be measured by replay");
    expect(out).not.toMatch(/0 of 0/);
    expect(out).toContain("Filed from a what-if");
  });

  it("flags a run computed against an earlier charter version", () => {
    const next = { ...charter, version: "1.1.0" };
    const out = withoutStyles(html(createElement(AmendmentList, { proposals: [PROPOSAL], charter: next, provingRuns: [RUN] })));
    expect(out).toContain("computed against v1.0.0");
    expect(out).toContain("active charter is v1.1.0");
  });

  it("a resolved amendment keeps its run for the record but offers no button", () => {
    const resolved: CharterAmendment = { ...PROPOSAL, status: "accepted", resolvedAt: AT, resolvedBy: "governance.lead" };
    const out = withoutStyles(html(createElement(AmendmentList, { proposals: [resolved, { ...fromCorrections, status: "rejected", resolvedAt: AT, resolvedBy: "governance.lead" }], charter, provingRuns: [RUN] })));
    expect(out).toContain("PRV-007");
    expect(out).not.toContain("Run proving run");
    expect(out).toContain("No proving run on file");
    expect(out).not.toMatch(/<button/);
  });

  it("shows where a Sourcebook amendment came from, escaping the quoted document text", () => {
    const sourced: CharterAmendment = {
      ...fromCorrections,
      id: "AMD-SRC.VERIFY-001",
      source: "sourcebook",
      evidenceClaimIds: [],
      provenance: { sourceId: "SRC-001", sourceTitle: "Claims desk <b>memo</b>", sourceSha256: "ab".repeat(32), draftingRunId: "DRF-001", findingId: "F-3", quote: 'A second adjuster must <script>alert("x")</script> sign off.', start: 10, end: 60 },
    };
    const out = withoutStyles(html(createElement(AmendmentList, { proposals: [sourced], charter })));
    expect(out).toContain("From Sourcebook");
    expect(out).toContain("SRC-001");
    expect(out).toContain("DRF-001");
    expect(out).not.toContain("<script>");
    expect(out).not.toContain("<b>memo</b>");
    expect(out).toContain("&lt;script&gt;");
    // Without the provingRuns prop the list still renders, as before this package.
    expect(out).toContain("No proving run on file");
  });

  it("keeps the empty state", () => {
    expect(html(createElement(AmendmentList, { proposals: [], charter }))).toContain("No charter amendments");
  });
});

describe("ProvingRunPanel, ProvingRunHistory and WhatIfForm", () => {
  it("prints a percentage only from 30 replayed claims, and always next to the counts", () => {
    const big: ProvingRun = { ...RUN, population: { claims: 70, replayed: 70, notReplayable: 0, baselineMismatch: 0 }, straightThrough: { before: { hits: 35, n: 70 }, after: { hits: 28, n: 70 } }, flippedCount: 7, synthetic: { hits: 70, n: 70 } };
    const out = withoutStyles(html(createElement(ProvingRunPanel, { run: big })));
    expect(out).toContain("35 of 70 (50%)");
    expect(out).toContain("28 of 70 (40%)");
    expect(out).toContain("7 of 35 (20%)");
    expect(withoutStyles(html(createElement(ProvingRunPanel, { run: RUN })))).not.toContain("%");
  });

  it("shows the population, the mismatch count, the synthetic share and every note of the run", () => {
    const out = withoutStyles(html(createElement(ProvingRunPanel, { run: RUN })));
    expect(out).toContain("Baseline mismatch");
    expect(out).toContain("7 of 12");
    expect(out).toContain("Small sample: 12 claims replayed.");
    expect(out).toContain("Replays routing only");
    expect(out).toMatch(/<caption>/);
    expect(out).toContain("governance.lead");
  });

  it("says when the flip list is shorter than the count", () => {
    const capped: ProvingRun = { ...RUN, flippedCount: 64 };
    expect(withoutStyles(html(createElement(ProvingRunPanel, { run: capped })))).toContain("2 of the 64");
  });

  it("escapes hostile text in stored runs (ids, requester, reasons)", () => {
    const hostile: ProvingRun = {
      ...RUN,
      requestedBy: '<img src=x onerror="alert(1)">',
      flipped: [{ ...RUN.flipped[0], claimId: 'CLM"><script>x</script>', addedReasons: ["<script>alert(2)</script>"] }],
      notes: ["<b>note</b>"],
    };
    const out = html(createElement(ProvingRunPanel, { run: hostile }));
    expect(out).not.toContain("<script>");
    expect(out).not.toContain("<img");
    expect(out).not.toContain("<b>note</b>");
    expect(out).toContain("/claims/CLM%22%3E%3Cscript%3Ex%3C%2Fscript%3E");
  });

  it("lists the history newest first with an honest one-line result per run", () => {
    const out = withoutStyles(html(createElement(ProvingRunHistory, { runs: [NOT_MEASURABLE_RUN, RUN], activeVersion: "1.0.0" })));
    expect(out.indexOf("PRV-008")).toBeLessThan(out.indexOf("PRV-007"));
    expect(out).toContain("Not measurable");
    expect(out).toContain("2 of 5");
    expect(html(createElement(ProvingRunHistory, { runs: [], activeVersion: "1.0.0" }))).toContain("No proving runs recorded yet");
  });

  it("renders the what-if form as a plain GET form with labelled controls and the values in force", () => {
    const out = withoutStyles(html(createElement(WhatIfForm, { query: { status: "invalid", key: "routing.maxFraudScore", raw: "1.5", message: "Enter a number from 0 to 1." }, routing: ROUTING })));
    expect(out).toMatch(/<form[^>]*method="get"[^>]*action="\/insights\/proving"|<form[^>]*action="\/insights\/proving"[^>]*method="get"/);
    expect(out).toMatch(/<label[^>]*for="whatif-key"/);
    expect(out).toMatch(/<label[^>]*for="whatif-value"/);
    expect(out).toMatch(/<option value="routing\.maxFraudScore" selected=""/);
    expect(out).toContain('value="1.5"');
    expect(out).toContain('aria-invalid="true"');
    expect(out).toContain("Enter a number from 0 to 1.");
    expect(out).toContain("$5,000.00");
    expect(out).toContain("0.25");
    expect(out).not.toContain("<script");
  });
});

/* ───────────────────────────── Fineness Check of the changed charter ───────────────────────────── */

describe("Fineness Check of the charter as it would read", () => {
  const charter = structuredClone(DEFAULT_PROCESS_CHARTER);
  const check = (id: string, group: FinenessCheck["group"], status: FinenessCheck["status"], detail: string, subjects: string[] = []): FinenessCheck => ({ id, group, status, subjects, detail });
  const CHECKS = [
    check("structure.reachable", "structure", "pass", "Every step can be reached."),
    check("controls.sla_cites_registry", "controls", "fail", "1 SLA control cites nothing.", ["CTRL-SRC-001-1"]),
    check("controls.declared_only", "controls", "warn", "7 controls are declared only.", ["CTRL-BETTERMENT-CHECK"]),
    check("provenance.amendment_resolver", "provenance", "fail", "Version 1.1.0 names no accepted amendment."),
    check("integrity.active_matches_snapshot", "integrity", "fail", "No snapshot."),
  ];

  afterEach(() => {
    vi.doUnmock("@/insights/fineness");
  });

  it("assesses a copy with the change applied, as a non-active charter, and keeps the structure and control checks only", async () => {
    const seen: { charter?: ProcessCharter; ctx?: FinenessContext } = {};
    vi.doMock("@/insights/fineness", () => ({
      assessCharter: (c: ProcessCharter, ctx: FinenessContext): FinenessReport => {
        seen.charter = c;
        seen.ctx = ctx;
        return { charterVersion: c.version, checks: CHECKS, failed: 3, warned: 1, stamp: "draft" };
      },
    }));
    const result = await assessHypothetical(charter, PROPOSAL.change, [PROPOSAL]);
    expect(result).toEqual({ status: "ok", checks: CHECKS.slice(0, 3) });
    // The copy carries the change; the charter handed in is untouched.
    expect(seen.charter?.version).toBe("1.1.0");
    expect(seen.charter?.nodes.find((n) => n.id === "grade")?.controls.map((c) => c.id)).toContain("CTRL-THRESHOLD-AUTO-APPROVE-LIMIT");
    expect(charter).toEqual(DEFAULT_PROCESS_CHARTER);
    expect(seen.ctx?.isActive).toBe(false);
    expect(seen.ctx?.amendments).toEqual([PROPOSAL]);
  });

  it("says 'unavailable' when the check cannot run, and returns nothing for a change that cannot be applied", async () => {
    vi.doMock("@/insights/fineness", () => ({
      assessCharter: () => {
        throw new Error("not implemented: WP6");
      },
    }));
    expect(await assessHypothetical(charter, PROPOSAL.change, [])).toEqual({ status: "unavailable" });
    expect(await assessHypothetical(charter, { kind: "remove_step", node: "verify" }, [])).toBeUndefined();
    expect(await assessHypothetical(charter, { kind: "adjust_threshold", key: "routing.maxFraudScore", from: 0.25, to: 9 }, [])).toBeUndefined();
  });

  it("lists failing and warning checks with their subjects, opens itself on a failure, and states its limits", () => {
    const out = html(createElement(HypotheticalFinenessList, { fineness: { status: "ok", checks: CHECKS.slice(0, 3) } }));
    expect(out).toMatch(/<details class="pr-fineness" open="">/);
    expect(out).toContain("Fineness Check if accepted: 1 failing, 1 warning, 1 passing (structure and control checks)");
    expect(out).toContain("controls.sla_cites_registry");
    expect(out).toContain("CTRL-SRC-001-1");
    expect(out).toContain("Fail");
    expect(out).toContain("Warning");
    expect(out).not.toContain("structure.reachable");
    expect(out).toContain("passing checks are not listed");
    expect(out).toContain("Passing means well-formed, not correct.");
    expect(out).toContain("Provenance and integrity checks are left out");
  });

  it("stays closed and lists every check when all pass; says so when unavailable; renders nothing without a result", () => {
    const allPass = html(createElement(HypotheticalFinenessList, { fineness: { status: "ok", checks: [CHECKS[0]] } }));
    expect(allPass).toMatch(/<details class="pr-fineness">/);
    expect(allPass).toContain("0 failing, 0 warnings, 1 passing");
    expect(allPass).toContain("structure.reachable");
    expect(html(createElement(HypotheticalFinenessList, { fineness: { status: "unavailable" } }))).toContain("The Fineness Check for the changed charter is not available.");
    expect(html(createElement(HypotheticalFinenessList, { fineness: undefined }))).toBe("");
  });

  it("is shown on an open amendment card only", () => {
    const fineness = new Map([[PROPOSAL.id, { status: "ok" as const, checks: CHECKS.slice(0, 3) }]]);
    const open = withoutStyles(html(createElement(AmendmentList, { proposals: [PROPOSAL], charter, provingRuns: [RUN], fineness })));
    expect(open).toContain("Fineness Check if accepted");
    const resolved = withoutStyles(html(createElement(AmendmentList, { proposals: [{ ...PROPOSAL, status: "rejected" }], charter, provingRuns: [RUN], fineness })));
    expect(resolved).not.toContain("Fineness Check if accepted");
  });
});
