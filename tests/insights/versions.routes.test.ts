/**
 * Routes, page and demo section of the Charter Redline and Version Cohorts (WP5):
 *   GET /api/charter/versions, GET /api/charter/diff?from=&to=, /insights/versions rendered to static markup, and
 *   scripts/demo-sections/redline.ts.
 *
 * The handlers and the page run against a REAL service on a temp store (simulated LLM, mock integrations): what
 * matters is what they say about the stored charter snapshots and the stored claims, and a mocked facade would
 * prove neither. Only the process singleton is replaced. A stub facade is used where the point is that an
 * unexpected failure stays opaque.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makeInsightDeps, scenarioSubmission } from "../helpers";
import { DEFAULT_PROCESS_CHARTER } from "@/agents/assayer/charter";
import type { MeridianService } from "@/core/service";
import type { CharterAmendment, CharterRedline, CharterVersionRef, CohortResult, CohortStatus, ProcessCharter, VersionComparison } from "@/core/types";
import type { InsightDeps } from "@/insights/deps";
import { createDemoIo } from "../../scripts/demo-sections/io";
import { demoSection } from "../../scripts/demo-sections/redline";

const state = vi.hoisted(() => ({ service: undefined as unknown }));

// Keep the real runtime (the helpers build real services from it) and replace only the process singleton.
vi.mock("@/core/runtime", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/core/runtime")>()), getMeridian: () => state.service }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, refresh: () => undefined, replace: () => undefined, back: () => undefined, prefetch: () => undefined }),
  usePathname: () => "/insights/versions",
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));

const AT = "2026-11-02T12:00:00.000Z";
const LIMIT = "routing.autoApproveLimitCents" as const;
const PHOTOS_ID = "AMD-PHOTOS_MISSING-001";
const ADD_PHOTOS = { kind: "add_control", node: "verify", control: { id: "CTRL-PHOTOS", kind: "evidence", description: "Photographs of the damage are on file before verification completes." } };

const req = (url: string, init: RequestInit = {}) => new Request(`http://localhost${url}`, init);
const getVersions = async () => (await import("@/app/api/charter/versions/route")).GET();
const getDiff = async (query: string) => (await import("@/app/api/charter/diff/route")).GET(req(`/api/charter/diff${query}`));

type DiffBody = { from: string; to: string; activeVersion: string; redline: CharterRedline; cohorts: VersionComparison };
type ErrorBody = { error: string; code: string; issues?: { path: string; message: string }[]; errorId?: string };

let meridian: MeridianService;
let deps: InsightDeps;

beforeEach(() => {
  ({ meridian, deps } = makeInsightDeps());
  state.service = meridian;
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** Files a proposed amendment directly and has a person accept it through the service, publishing the next version. */
async function acceptAmendment(id: string, change: Record<string, unknown>, reviewer = "governance.lead"): Promise<void> {
  await meridian.getCharter();
  const proposal: CharterAmendment = { id, createdAt: AT, source: "human_correction", title: "t", description: "d", change, evidenceClaimIds: [], status: "proposed" };
  await deps.db.collection<CharterAmendment>("amendments").upsert(proposal);
  await meridian.resolveAmendment(id, "accepted", reviewer);
}

/** The demo claims, then a what-if proving run on the payout limit filed as an amendment and accepted: charter 1.1.0. */
async function demoWithAcceptedWhatIf(): Promise<{ runId: string; amendmentId: string }> {
  await meridian.seedDemo();
  const run = await meridian.runProvingRun({ kind: "what_if", key: LIMIT, to: 250_000 }, "process.analyst");
  const filed = await meridian.proposeThresholdAmendment({ key: LIMIT, to: 250_000, proposedBy: "process.analyst", provingRunId: run.id });
  await meridian.resolveAmendment(filed.id, "accepted", "governance.lead");
  return { runId: run.id, amendmentId: filed.id };
}

/** Changes a stored charter document where it rests. */
async function editAtRest(docId: string, mutate: (charter: ProcessCharter) => void): Promise<void> {
  const charters = deps.db.collection<{ id: string; charter: ProcessCharter }>("charters");
  const doc = await charters.get(docId);
  if (!doc) throw new Error(`no charter document ${docId}`);
  mutate(doc.charter);
  await charters.upsert(doc);
}

const storeSnapshot = async () =>
  JSON.stringify([
    await deps.db.collection("charters").list(),
    await deps.db.collection("amendments").list(),
    await deps.db.collection("claims").list(),
    await deps.db.collection("proving_runs").list(),
    (await deps.ledger.list()).length,
  ]);

/** A facade whose every read fails: a handler that answers without a 500 did not touch the store. */
const failingService = (message = "store unavailable: /var/secret/path") =>
  new Proxy(
    {},
    {
      get: () => () => Promise.reject(new Error(message)),
    },
  );

/* ───────────────────────────── GET /api/charter/versions ───────────────────────────── */

describe("GET /api/charter/versions", () => {
  it("lists the seeded version on a fresh store, uncached", async () => {
    const res = await getVersions();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({
      count: 1,
      activeVersion: "1.0.0",
      versions: [{ version: "1.0.0", publishedAt: DEFAULT_PROCESS_CHARTER.updatedAt, active: true, change: DEFAULT_PROCESS_CHARTER.changelog[0].change }],
    });
  });

  it("lists every published version oldest first with the amendment behind each", async () => {
    await acceptAmendment(PHOTOS_ID, ADD_PHOTOS);
    await acceptAmendment("AMD-WIF.LIMIT-001", { kind: "adjust_threshold", key: LIMIT, from: 500_000, to: 250_000 });
    const body = (await (await getVersions()).json()) as { count: number; activeVersion: string; versions: CharterVersionRef[] };
    expect(body.count).toBe(3);
    expect(body.activeVersion).toBe("1.2.0");
    expect(body.versions.map((v) => [v.version, v.active, v.proposalId])).toEqual([
      ["1.0.0", false, undefined],
      ["1.1.0", false, PHOTOS_ID],
      ["1.2.0", true, "AMD-WIF.LIMIT-001"],
    ]);
  });

  it("is a read-only GET: the module exports no mutating handler", async () => {
    for (const path of ["@/app/api/charter/versions/route", "@/app/api/charter/diff/route"] as const) {
      const mod: Record<string, unknown> = await import(path);
      expect(Object.keys(mod).sort()).toEqual(["GET", "dynamic", "runtime"]);
      expect(mod.runtime).toBe("nodejs");
      expect(mod.dynamic).toBe("force-dynamic");
    }
  });

  it("keeps an unexpected failure opaque", async () => {
    state.service = failingService();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const res = await getVersions();
    expect(res.status).toBe(500);
    const body = (await res.json()) as ErrorBody;
    expect(body).toMatchObject({ error: "Internal server error", code: "internal_error" });
    expect(JSON.stringify(body)).not.toContain("secret");
    expect(errors).toHaveBeenCalledOnce();
  });
});

/* ───────────────────────────── GET /api/charter/diff ───────────────────────────── */

describe("GET /api/charter/diff", () => {
  it("returns 400 when a parameter is missing, blank or too long, naming the parameter", async () => {
    await meridian.getCharter();
    const cases: [string, string[]][] = [
      ["", ["from", "to"]],
      ["?from=1.0.0", ["to"]],
      ["?to=1.0.0", ["from"]],
      ["?from=&to=%20%20", ["from", "to"]],
      [`?from=${"1".repeat(33)}&to=1.0.0`, ["from"]],
    ];
    for (const [query, paths] of cases) {
      const res = await getDiff(query);
      expect(res.status, query).toBe(400);
      const body = (await res.json()) as ErrorBody;
      expect(body.code).toBe("validation_error");
      expect(body.issues?.map((i) => i.path)).toEqual(paths);
    }
  });

  it("returns 404 for a version with no published snapshot, on either side", async () => {
    await acceptAmendment(PHOTOS_ID, ADD_PHOTOS);
    for (const query of ["?from=9.9.9&to=1.1.0", "?from=1.0.0&to=9.9.9", "?from=__proto__&to=1.0.0", "?from=active&to=1.0.0", "?from=1.0.0&to=constructor"]) {
      const res = await getDiff(query);
      expect(res.status, query).toBe(404);
      expect(((await res.json()) as ErrorBody).code).toBe("not_found");
    }
  });

  it("answers a hostile version string with JSON and never reflects it as markup", async () => {
    await meridian.getCharter();
    const res = await getDiff(`?from=${encodeURIComponent("<script>alert(1)</script>")}&to=1.0.0`);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(((await res.json()) as ErrorBody).error).toBe("Charter version <script>alert(1)</script> not found");
  });

  it("does not serve a snapshot stored under another version's id", async () => {
    await meridian.getCharter();
    await deps.db.collection<{ id: string; charter: ProcessCharter }>("charters").upsert({ id: "version:1.5.0", charter: { ...structuredClone(DEFAULT_PROCESS_CHARTER), version: "1.0.0" } });
    expect((await getDiff("?from=1.0.0&to=1.5.0")).status).toBe(404);
  });

  it("returns 400 when from is a later version than to: attribution reads forward only", async () => {
    await acceptAmendment(PHOTOS_ID, ADD_PHOTOS);
    const res = await getDiff("?from=1.1.0&to=1.0.0");
    expect(res.status).toBe(400);
    const body = (await res.json()) as ErrorBody;
    expect(body.error).toBe("from (1.1.0) is a later version than to (1.0.0); put the older version first");
    expect(body.issues).toEqual([{ path: "from", message: "must not be later than to" }]);
  });

  it("returns an empty redline for a version against itself", async () => {
    await meridian.getCharter();
    const res = await getDiff("?from=1.0.0&to=1.0.0");
    expect(res.status).toBe(200);
    const body = (await res.json()) as DiffBody;
    expect(body.redline).toEqual({ from: "1.0.0", to: "1.0.0", deltas: [], unattributed: [] });
    expect(body.cohorts.verdict).toBe("insufficient_data");
  });

  it("returns the attributed redline and the cohorts as counts after an accepted what-if, and writes nothing", async () => {
    const { runId, amendmentId } = await demoWithAcceptedWhatIf();
    const before = await storeSnapshot();
    const res = await getDiff("?from=1.0.0&to=1.1.0");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const text = await res.text();
    const body = JSON.parse(text) as DiffBody;

    expect(body).toMatchObject({ from: "1.0.0", to: "1.1.0", activeVersion: "1.1.0" });
    expect(body.redline.unattributed).toEqual([]);
    expect(body.redline.deltas).toEqual([
      { kind: "threshold_changed", node: "grade", thresholdKey: LIMIT, after: "$2,500.00", attributedTo: { version: "1.1.0", proposalId: amendmentId, resolvedBy: "governance.lead" } },
      {
        kind: "control_added",
        node: "grade",
        controlId: "CTRL-THRESHOLD-AUTO-APPROVE-LIMIT",
        after: "Governed threshold: payouts above $2,500.00 route to human review (previously $5,000.00). [four_eyes]",
        attributedTo: { version: "1.1.0", proposalId: amendmentId, resolvedBy: "governance.lead" },
      },
    ]);
    expect(amendmentId).toMatch(/^AMD-WIF\./);

    // Five claims graded under 1.0.0, none yet under 1.1.0: insufficient data, counts only, no percentage anywhere.
    expect(body.cohorts.verdict).toBe("insufficient_data");
    expect(body.cohorts.minCohort).toBe(30);
    expect(body.cohorts.from).toMatchObject({ version: "1.0.0", gradedClaims: 5 });
    expect(body.cohorts.to).toMatchObject({ version: "1.1.0", gradedClaims: 0 });
    expect(body.cohorts.variantDistance).toBeNull();
    expect(body.cohorts.predicted?.provingRunId).toBe(runId);
    expect(body.cohorts.caveats.some((c) => c.includes("claim mix"))).toBe(true);
    expect(text).not.toContain("%");

    expect(await storeSnapshot()).toBe(before);
  });

  it("reports a snapshot edited at rest as unattributed", async () => {
    await acceptAmendment(PHOTOS_ID, ADD_PHOTOS);
    await editAtRest("version:1.1.0", (charter) => {
      const ack = charter.nodes.find((n) => n.id === "acknowledge")?.controls.find((c) => c.id === "CTRL-ACK-15D");
      if (ack) ack.description = "Acknowledge whenever convenient.";
    });
    const body = (await (await getDiff("?from=1.0.0&to=1.1.0")).json()) as DiffBody;
    expect(body.redline.deltas.map((d) => d.controlId)).toEqual(["CTRL-PHOTOS"]);
    expect(body.redline.unattributed).toHaveLength(1);
    expect(body.redline.unattributed[0]).toMatchObject({ kind: "control_changed", controlId: "CTRL-ACK-15D" });
    expect(body.redline.unattributed[0].after).toContain("Acknowledge whenever convenient.");
  });

  it("keeps an unexpected failure opaque", async () => {
    state.service = failingService();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const res = await getDiff("?from=1.0.0&to=1.1.0");
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("secret");
    expect(errors).toHaveBeenCalledOnce();
  });

  it("refuses a malformed request before reading the store", async () => {
    state.service = failingService();
    expect((await getDiff("?from=1.0.0")).status).toBe(400);
  });
});

/* ───────────────────────────── /insights/versions ───────────────────────────── */

async function renderPage(params: Record<string, string | string[]> = {}): Promise<string> {
  const Page = (await import("@/app/insights/versions/page")).default as (props: { searchParams: Promise<Record<string, string | string[] | undefined>> }) => Promise<ReactElement>;
  return renderToStaticMarkup(await Page({ searchParams: Promise.resolve(params) }));
}
/** Page text without stylesheets (CSS legitimately contains "%"). */
const withoutStyles = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, "");
const selected = (html: string, name: string) => new RegExp(`<select[^>]*name="${name}"[^>]*>.*?<option value="([^"]*)" selected="">`, "s").exec(html)?.[1];

describe("/insights/versions", () => {
  it("is a server component with plain GET selects: no client directive, no script handlers", async () => {
    const root = join(__dirname, "..", "..", "src");
    for (const file of ["app/insights/versions/page.tsx", "components/insights/RedlineTable.tsx", "components/insights/VersionCohortsTable.tsx"]) {
      const source = readFileSync(join(root, file), "utf8");
      expect(source).not.toMatch(/^\s*["']use client["']/m);
      expect(source).not.toMatch(/\bon(Click|Change|Submit)=/);
      expect(source).not.toMatch(/\buse(State|Effect|Router)\(/);
    }
    const html = await renderPage();
    expect(html).toMatch(/<form[^>]*method="get"[^>]*action="\/insights\/versions"|<form[^>]*action="\/insights\/versions"[^>]*method="get"/);
    expect(html).toMatch(/<select[^>]*name="from"/);
    expect(html).toMatch(/<select[^>]*name="to"/);
    expect(html).toMatch(/<button type="submit"[^>]*>Compare<\/button>/);
  });

  it("renders the frame and one published version on a fresh store, with nothing to compare", async () => {
    const html = withoutStyles(await renderPage());
    expect(html).toContain("Charter Versions");
    expect(html).toMatch(/<a[^>]*aria-current="page"[^>]*href="\/insights\/versions"|<a[^>]*href="\/insights\/versions"[^>]*aria-current="page"/);
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(html).toMatch(/<caption>1 published charter version\./);
    expect(html).toContain("Only one charter version has been published, so there is nothing to compare yet.");
    expect(html).toContain("Same version on both sides");
    expect(html).toContain("Insufficient data");
    expect(html).not.toContain("Synthetic cohort");
    expect(html).not.toContain("%");
  });

  it("defaults to the last two versions and shows the attributed redline with the amendment and the resolver", async () => {
    await acceptAmendment(PHOTOS_ID, ADD_PHOTOS, "alice.adjuster");
    const { amendmentId, runId } = await demoWithAcceptedWhatIf();
    const html = await renderPage();
    const text = withoutStyles(html);

    // Three versions; the default pair is the latest change, 1.1.0 → 1.2.0.
    expect(text).toMatch(/<caption>3 published charter versions\./);
    expect(selected(text, "from")).toBe("1.1.0");
    expect(selected(text, "to")).toBe("1.2.0");
    expect(text).toContain("Charter redline: v1.1.0 to v1.2.0");
    expect(text).toMatch(/<caption>Charter redline: 2 changes from v1\.1\.0 to v1\.2\.0, each reproduced by replaying an accepted amendment\./);
    expect(text).toContain("Threshold moved");
    expect(text).toContain("not governed by the charter");
    expect(text).toContain('<ins class="rl-ins">$2,500.00</ins>');
    expect(text).toContain("Control added");
    expect(text).toContain("CTRL-THRESHOLD-AUTO-APPROVE-LIMIT");
    expect(text).toContain(`href="/charter#proposal-${amendmentId}"`);
    expect(text).toContain("accepted by governance.lead");
    expect(text).not.toContain("accepted by alice.adjuster");
    expect(text).toContain("Unattributed changes (0)");
    expect(text).toContain("This list should stay empty.");
    expect(text).not.toContain('role="alert"');

    // Cohorts: five demo claims graded under 1.0.0, so both sides of this pair are empty; counts only.
    expect(text).toContain("Insufficient data");
    expect(text).toContain("so every figure below is a count and no difference is computed");
    expect(text).toContain(`Proving run ${runId} predicted that`);
    expect(text).not.toContain("%");
    // Package CSS ships as hoisted <style href precedence> sheets (React merges them into one element when rendered statically).
    const sheets = [...html.matchAll(/<style[^>]*data-href="([^"]*)"/g)].flatMap((m) => m[1].split(" "));
    expect(sheets).toEqual(expect.arrayContaining(["meridian-insights-redline", "meridian-insights-versions"]));
    expect(sheets.every((id) => id.startsWith("meridian-insights-"))).toBe(true);
  });

  it("shows the whole history when asked, with each change attributed to its own amendment and person", async () => {
    await acceptAmendment(PHOTOS_ID, ADD_PHOTOS, "alice.adjuster");
    await acceptAmendment("AMD-WIF.LIMIT-001", { kind: "adjust_threshold", key: LIMIT, from: 500_000, to: 250_000 }, "bob.owner");
    const text = withoutStyles(await renderPage({ from: "1.0.0", to: "1.2.0" }));
    expect(selected(text, "from")).toBe("1.0.0");
    expect(selected(text, "to")).toBe("1.2.0");
    expect(text).toMatch(/<caption>Charter redline: 3 changes from v1\.0\.0 to v1\.2\.0/);
    expect(text).toContain("accepted by alice.adjuster");
    expect(text).toContain("accepted by bob.owner");
    expect(text).toContain(`href="/charter#proposal-${PHOTOS_ID}"`);
    // Step labels come from the charter; ids are shown beside them.
    expect(text).toContain('<span class="rl-step">Verify coverage &amp; risk</span><span class="rl-id">verify</span>');
    // No proving run was recorded for the amendment behind 1.2.0, and the page says so instead of showing a prediction.
    expect(text).toContain("No proving run is on file for AMD-WIF.LIMIT-001, the amendment behind v1.2.0");
    expect(text).toContain("No proving-run prediction is available for v1.2.0.");
  });

  it("marks a word-level difference with <del> and <ins> when a control's text was replaced", async () => {
    await acceptAmendment("AMD-WIF.LIMIT-001", { kind: "adjust_threshold", key: LIMIT, from: 500_000, to: 250_000 });
    await acceptAmendment("AMD-WIF.LIMIT-002", { kind: "adjust_threshold", key: LIMIT, from: 250_000, to: 100_000 });
    const text = withoutStyles(await renderPage());
    expect(text).toContain("Control changed");
    expect(text).toContain('payouts above</span><span> <del class="rl-del">$2,500.00</del></span><span> <ins class="rl-ins">$1,000.00</ins></span>');
    expect(text).toContain('<del class="rl-del">$2,500.00</del><span class="rl-arrow" aria-hidden="true">→</span><span class="sr-only"> changed to </span><ins class="rl-ins">$1,000.00</ins>');
  });

  it("names an unknown version, escapes it, and falls back to the default pair", async () => {
    await acceptAmendment(PHOTOS_ID, ADD_PHOTOS);
    const text = withoutStyles(await renderPage({ from: '<img src=x onerror="alert(1)">', to: ["9.9.9", "1.0.0"] }));
    expect(text).not.toContain("<img");
    expect(text).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(text).toContain("are not a published charter version. Showing v1.0.0 to v1.1.0 instead.");
    expect(selected(text, "from")).toBe("1.0.0");
    expect(selected(text, "to")).toBe("1.1.0");
  });

  it("puts a pair given newest-first in order and says so", async () => {
    await acceptAmendment(PHOTOS_ID, ADD_PHOTOS);
    const text = withoutStyles(await renderPage({ from: "1.1.0", to: "1.0.0" }));
    expect(text).toContain("The newer version was given first. The pair is shown oldest to newest (v1.0.0 to v1.1.0)");
    expect(text).toContain("Charter redline: v1.0.0 to v1.1.0");
    expect(text).toContain("Unattributed changes (0)");
  });

  it("raises an alert for a change no accepted amendment explains, and escapes hostile charter text", async () => {
    await acceptAmendment(PHOTOS_ID, ADD_PHOTOS);
    await editAtRest("version:1.1.0", (charter) => {
      const verify = charter.nodes.find((n) => n.id === "verify");
      verify?.controls.push({ id: "CTRL-<b>X</b>", kind: "evidence", description: '<script>alert("x")</script> pay everything' });
    });
    const text = withoutStyles(await renderPage());
    expect(text).toContain("Unattributed changes (1)");
    expect(text).toMatch(/<div class="callout callout-danger" role="alert">/);
    expect(text).toContain("1 change that no accepted amendment explains");
    expect(text).toContain("No accepted amendment explains this");
    expect(text).not.toContain("<script>alert");
    expect(text).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; pay everything [evidence]");
    expect(text).toContain("CTRL-&lt;b&gt;X&lt;/b&gt;");
    // The genuine change is still attributed.
    expect(text).toContain(`href="/charter#proposal-${PHOTOS_ID}"`);
  });

  it("points at the latest pair with graded claims on both sides when the newest version has none yet", async () => {
    await meridian.seedDemo();
    await acceptAmendment(PHOTOS_ID, ADD_PHOTOS);
    await meridian.submitClaim(scenarioSubmission("clean-auto"));
    await acceptAmendment("AMD-WIF.LIMIT-001", { kind: "adjust_threshold", key: LIMIT, from: 500_000, to: 250_000 });

    const text = withoutStyles(await renderPage());
    // Default pair 1.1.0 → 1.2.0: nothing has been graded under 1.2.0, so the page offers 1.0.0 and 1.1.0.
    expect(selected(text, "to")).toBe("1.2.0");
    expect(text).toContain("One side of this pair has no graded claims yet. The latest two versions that both have graded claims are v1.0.0 and v1.1.0:");
    expect(text).toContain('<a href="/insights/versions?from=1.0.0&amp;to=1.1.0#cohorts">compare those</a>');

    // Following the link shows that pair and no further suggestion.
    const followed = withoutStyles(await renderPage({ from: "1.0.0", to: "1.1.0" }));
    expect(followed).not.toContain("One side of this pair has no graded claims yet.");
    expect(followed).toContain("v1.0.0 has 5 and v1.1.0 has 1, so every figure below is a count and no difference is computed.");
    expect(followed).not.toContain("%");

    // The demo section shows both pairs, each caveat once.
    const lines: string[] = [];
    await demoSection(meridian, createDemoIo({ write: (l) => lines.push(l), color: false }), []);
    const out = lines.join("\n");
    expect(out).toContain("2. Version cohorts: insufficient data (v1.1.0: 1 graded claim; v1.2.0: 0; a comparison needs 30 in each).");
    expect(out).toContain("3. The latest two versions that both have graded claims: insufficient data (v1.0.0: 5 graded claims; v1.1.0: 1; a comparison needs 30 in each).");
    expect(lines.filter((l) => l.includes("Before and after are different claims."))).toHaveLength(1);
    expect(out).not.toContain("%");
  });

  it("carries every honesty caveat of the feature in its copy", async () => {
    await acceptAmendment(PHOTOS_ID, ADD_PHOTOS);
    const text = withoutStyles(await renderPage());
    for (const caveat of [
      "Before and after are different claims.",
      "confounded by claim mix",
      "the newer cohort may be a single claim, so the verdict is usually “insufficient data”, and that is the correct output",
      "Only two kinds of change exist.",
      "Nothing can be removed through an amendment",
      "“Added” in the changelog can read “changed” here.",
      "Acceptance replaces a control that already has the same id",
      "There is no change-point test and no alerting.",
      "There is no restore.",
      "No change-point or significance test is run and nothing alerts.",
    ]) {
      expect(text, caveat).toContain(caveat);
    }
    expect(text.toLowerCase()).not.toContain("root cause");
    expect(text.toLowerCase()).not.toContain("happy path");
    expect(text).not.toContain("%");
  });

  it("shows the synthetic banner and the wave caveat when the store holds the cohort", async () => {
    await demoWithAcceptedWhatIf();
    const cohort: CohortStatus = { loaded: true, generator: "proving-cohort/1", seed: 7, waves: 2, claims: 70, plantedEffects: ["3 reviews decided after the decision clock"] };
    vi.spyOn(meridian, "cohortStatus").mockResolvedValue(cohort);
    // Mark the stored claims as cohort claims, as the seeder does.
    const claims = deps.db.collection<{ id: string; submission: { scenario?: string } }>("claims");
    for (const claim of await claims.list()) await claims.upsert({ ...claim, submission: { ...claim.submission, scenario: "cohort:A:demo" } });

    const text = withoutStyles(await renderPage());
    expect(text).toContain("Synthetic cohort");
    expect(text).toContain("3 reviews decided after the decision clock");
    expect(text).toContain("wave B repeats wave A inputs, so a match between the proving-run prediction and the observed change is expected by construction");
  });
});

/* ───────────────────────────── Over a sampled Proving Cohort ───────────────────────────── */

describe("over a sampled Proving Cohort (two waves of 5, seeded through the real pipeline)", () => {
  let cohort: ReturnType<typeof makeInsightDeps>;
  let seeded: CohortResult;

  beforeAll(async () => {
    cohort = makeInsightDeps();
    seeded = await cohort.meridian.seedCohort({ seed: 7, waves: 2, sample: 5 });
  }, 180_000);
  beforeEach(() => {
    state.service = cohort.meridian;
  });

  it("finds two versions, with the change between the waves attributed to the impact-study amendment and its owner", async () => {
    expect(seeded.ledgerOk).toBe(true);
    const versions = ((await (await getVersions()).json()) as { versions: CharterVersionRef[] }).versions;
    expect(versions.map((v) => [v.version, v.active])).toEqual([
      ["1.0.0", false],
      ["1.1.0", true],
    ]);
    expect(versions[1].proposalId).toMatch(/^AMD-WIF\.[A-Z_]+-\d{3}$/);

    const body = (await (await getDiff("?from=1.0.0&to=1.1.0")).json()) as DiffBody;
    expect(body.redline.unattributed).toEqual([]);
    expect(body.redline.deltas.map((d) => [d.kind, d.attributedTo?.proposalId, d.attributedTo?.resolvedBy])).toEqual([
      ["threshold_changed", versions[1].proposalId, "cohort-owner"],
      ["control_added", versions[1].proposalId, "cohort-owner"],
    ]);
  });

  it("keys the two waves by the version they were graded under and sets the proving-run prediction beside them", async () => {
    const text = await (await getDiff("?from=1.0.0&to=1.1.0")).text();
    const { cohorts } = JSON.parse(text) as DiffBody;
    const graded = (await cohort.meridian.listClaims()).filter((c) => c.grades.some((g) => g.stage === "pre_decision")).length;
    expect(cohorts.from.gradedClaims).toBeGreaterThan(0);
    expect(cohorts.to.gradedClaims).toBeGreaterThan(0);
    expect(cohorts.from.gradedClaims + cohorts.to.gradedClaims).toBe(graded);
    // Ten claims cannot carry a rate: counts only, whatever the two waves look like.
    expect(cohorts.verdict).toBe("insufficient_data");
    expect(cohorts.variantDistance).toBeNull();
    expect(text.slice(text.indexOf('"cohorts"'))).not.toContain("%");

    // The run the cohort owner filed with the amendment on day 13 is the prediction.
    const amendment = (await cohort.meridian.listAmendments()).find((a) => a.source === "impact_study" && a.status === "accepted");
    expect(amendment?.provingRunId).toBeDefined();
    expect(cohorts.predicted?.provingRunId).toBe(amendment?.provingRunId);
    expect(cohorts.caveats.some((c) => c.includes("claim mix"))).toBe(true);
    expect(cohorts.caveats.some((c) => c.includes("wave B repeats wave A inputs"))).toBe(true);
  });

  it("renders the page with the synthetic banner and the wave caveat, and the demo section agrees", async () => {
    const text = withoutStyles(await renderPage());
    expect(text).toContain("Synthetic cohort");
    expect(text).toContain("Charter redline: v1.0.0 to v1.1.0");
    expect(text).toContain("accepted by cohort-owner");
    expect(text).toContain("Unattributed changes (0)");
    expect(text).toContain("Insufficient data");
    expect(text).toContain("wave B repeats wave A inputs");
    expect(text).toMatch(/\d+ of the \d+ claims in these two cohorts are synthetic \(Proving Cohort\)/);
    // Both waves have graded claims, so the default pair is already the one with data.
    expect(text).not.toContain("One side of this pair has no graded claims yet.");

    const lines: string[] = [];
    await demoSection(cohort.meridian, createDemoIo({ write: (l) => lines.push(l), color: false }), []);
    const out = lines.join("\n");
    expect(out).toContain("1. Redline v1.0.0 → v1.1.0: 2 attributed changes, 0 unattributed.");
    expect(out).toContain("cohort-owner");
    expect(out).toContain("2. Version cohorts: insufficient data");
    expect(out).toContain("wave B repeats wave A inputs");
    expect(out).not.toContain("%");
  });
});

/* ───────────────────────────── Demo section ───────────────────────────── */

describe("demo section: Charter Redline and Version Cohorts", () => {
  const run = async (args: readonly string[] = []) => {
    const lines: string[] = [];
    await demoSection(meridian, createDemoIo({ write: (l) => lines.push(l), color: false }), args);
    return lines;
  };

  it("says there is nothing to compare with one version", async () => {
    const out = (await run()).join("\n");
    expect(out).toContain("▸ Charter Redline and Version Cohorts");
    expect(out).toContain("v1.0.0");
    expect(out).toContain("Only one charter version to show (v1.0.0).");
    expect(out).not.toContain("Redline v");
  });

  it("prints the redline after an acceptance, with the amendment and the resolver, and the cohorts as counts", async () => {
    const { amendmentId, runId } = await demoWithAcceptedWhatIf();
    const before = await storeSnapshot();
    const lines = await run();
    const out = lines.join("\n");

    expect(out).toContain("1. Redline v1.0.0 → v1.1.0: 2 attributed changes, 0 unattributed.");
    const threshold = lines.find((l) => l.includes("Threshold moved"));
    expect(threshold).toContain("routing.autoApproveLimitCents");
    expect(threshold).toContain("not governed");
    expect(threshold).toContain("$2,500.00");
    expect(threshold).toContain(amendmentId);
    expect(threshold).toContain("governance.lead");
    expect(out).toContain("Unattributed: none.");
    expect(out).toContain("2. Version cohorts: insufficient data (v1.0.0: 5 graded claims; v1.1.0: 0; a comparison needs 30 in each).");
    expect(lines.find((l) => l.includes("Graded claims"))).toMatch(/Graded claims\s+5\s+0$/);
    expect(out).toContain(`Proving run ${runId} predicted that`);
    expect(out).toContain("claim mix");
    expect(out).toContain("No change-point or significance test is run and nothing alerts.");
    expect(out).not.toContain("%");
    expect(out).not.toContain("Difference");

    // The section only reads.
    expect(await storeSnapshot()).toBe(before);
  });

  it("honours the pair flags, reports an unknown version and an unattributed change", async () => {
    await acceptAmendment(PHOTOS_ID, ADD_PHOTOS);
    await acceptAmendment("AMD-WIF.LIMIT-001", { kind: "adjust_threshold", key: LIMIT, from: 500_000, to: 250_000 });
    await editAtRest("version:1.2.0", (charter) => {
      charter.edges.push({ from: "intake", to: "payment" });
    });

    const whole = (await run(["--redline-from=1.0.0", "--redline-to=1.2.0"])).join("\n");
    expect(whole).toContain("1. Redline v1.0.0 → v1.2.0: 3 attributed changes, 1 unattributed.");
    expect(whole).toContain("Unattributed: 1 change that no accepted amendment explains");
    expect(whole).toContain("intake → payment");

    const unknown = (await run(["--redline-from=7.7.7"])).join("\n");
    expect(unknown).toContain("Version 7.7.7 is not a published charter version; using the default pair.");
    expect(unknown).toContain("1. Redline v1.1.0 → v1.2.0:");

    const reversed = (await run(["--redline-from=1.2.0", "--redline-to=1.0.0"])).join("\n");
    expect(reversed).toContain("The newer version was given first; the pair is shown oldest to newest.");
    expect(reversed).toContain("1. Redline v1.0.0 → v1.2.0:");
  });
});
