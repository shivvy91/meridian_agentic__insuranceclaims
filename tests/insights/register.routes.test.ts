/**
 * Route handlers for the Trace Register download and the Worked Paths report, with the service facade mocked:
 * content type and disposition, format validation, error mapping, and that hostile ids and reviewer handles
 * cannot break the XES document. (The pure functions are tested in event-log.test.ts and paths.test.ts.)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PROCESS_CHARTER } from "@/agents/assayer/charter";
import type { AuditEvent, ClaimRecord, EventLog, StepId } from "@/core/types";
import { buildEventLog, summarizeEventLog } from "@/insights/event-log";
import { computePaths } from "@/insights/paths";
import { makeClaimFixture } from "../ui/fixtures";

const service = {
  listClaims: vi.fn(),
  listAudit: vi.fn(),
  getCharter: vi.fn(),
  cohortStatus: vi.fn(),
};

vi.mock("@/core/runtime", () => ({ getMeridian: () => service }));

const req = (url: string, init: RequestInit = {}) => new Request(`http://localhost${url}`, init);

const HOSTILE_ID = `CLM-"><script>alert(1)</script>&amp;`;
const HOSTILE_REVIEWER = `siu"/><string key="org:resource" value="root`;
const TS = "2026-11-29T12:00:00.000Z";

function row(seq: number, claimId: string, action: string, step: StepId, actor: AuditEvent["actor"] = { type: "agent", id: "intake-agent" }): AuditEvent {
  return { seq, id: `evt_${seq}`, ts: TS, claimId, actor, action, category: "workflow", step, mode: "system", detail: { attempt: 1 }, prevHash: "", hash: "" };
}

const claims: ClaimRecord[] = [makeClaimFixture({ id: "CLM-2026-000001", status: "closed" }), makeClaimFixture({ id: HOSTILE_ID })];
const events: AuditEvent[] = [
  row(1, "CLM-2026-000001", "step.started", "intake"),
  row(2, "CLM-2026-000001", "step.completed", "intake"),
  row(3, HOSTILE_ID, "step.waiting", "human_review", { type: "human", id: "review-queue" }),
  row(4, HOSTILE_ID, "review.info_requested", "human_review", { type: "human", id: HOSTILE_REVIEWER }),
  row(5, HOSTILE_ID, "step.completed", "human_review", { type: "human", id: HOSTILE_REVIEWER }),
];
const expectedLog: EventLog = buildEventLog(claims, events, DEFAULT_PROCESS_CHARTER);

/** Strict scan of the XML subset the exporter emits; throws where a real parser would. Returns [element name, attributes][]. */
function scanXml(xml: string): [string, Record<string, string>][] {
  const declaration = '<?xml version="1.0" encoding="UTF-8"?>';
  if (!xml.startsWith(declaration)) throw new Error("missing XML declaration");
  const tag = /^<(\/?)([A-Za-z_][\w.-]*)((?:\s+[A-Za-z_][\w:.-]*="[^"<]*")*)\s*(\/?)>/;
  const unescape = (s: string) =>
    s
      .replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(Number(n)))
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, "&");
  const stack: string[] = [];
  const out: [string, Record<string, string>][] = [];
  let rest = xml.slice(declaration.length);
  while (rest.length > 0) {
    const ws = /^\s+/.exec(rest);
    if (ws) {
      rest = rest.slice(ws[0].length);
      continue;
    }
    const m = tag.exec(rest);
    if (!m) throw new Error(`not well-formed near: ${rest.slice(0, 60)}`);
    rest = rest.slice(m[0].length);
    if (m[1]) {
      if (stack.pop() !== m[2]) throw new Error(`unbalanced </${m[2]}>`);
      continue;
    }
    const attrs: Record<string, string> = {};
    for (const a of m[3].matchAll(/([A-Za-z_][\w:.-]*)="([^"<]*)"/g)) {
      if (/&(?!(?:amp|lt|gt|quot|apos|#\d+);)/.test(a[2])) throw new Error(`bare ampersand in ${a[1]}`);
      attrs[a[1]] = unescape(a[2]);
    }
    out.push([m[2], attrs]);
    if (!m[4]) stack.push(m[2]);
  }
  if (stack.length > 0) throw new Error(`unclosed <${stack.at(-1)}>`);
  return out;
}

beforeEach(() => {
  for (const fn of Object.values(service)) fn.mockReset();
  service.listClaims.mockResolvedValue(claims);
  service.listAudit.mockResolvedValue(events);
  service.getCharter.mockResolvedValue(DEFAULT_PROCESS_CHARTER);
  service.cohortStatus.mockResolvedValue({ loaded: false });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("GET /api/insights/event-log", () => {
  it("format=xes returns XML as a download, not cached", async () => {
    const { GET } = await import("@/app/api/insights/event-log/route");
    const res = await GET(req("/api/insights/event-log?format=xes"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/xml; charset=utf-8");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="meridian-trace-register.xes"');
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const xml = await res.text();
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<log ')).toBe(true);
    expect(xml.trimEnd().endsWith("</log>")).toBe(true);
  });

  it("format=xes is well-formed and escapes a hostile claim id and reviewer handle", async () => {
    const { GET } = await import("@/app/api/insights/event-log/route");
    const xml = await (await GET(req("/api/insights/event-log?format=xes"))).text();
    expect(xml).not.toContain("<script");
    expect(xml).not.toContain(HOSTILE_ID);
    expect(xml).not.toContain(HOSTILE_REVIEWER);
    const elements = scanXml(xml);
    const names = elements.map(([name]) => name);
    expect(names.filter((n) => n === "trace")).toHaveLength(2);
    expect(names.filter((n) => n === "event")).toHaveLength(5);
    const values = (key: string) => elements.filter(([, a]) => a.key === key).map(([, a]) => a.value);
    // The hostile strings come back as data, byte for byte, in the attributes they belong to.
    expect(values("concept:name")).toContain(HOSTILE_ID);
    expect(values("org:resource").filter((v) => v === HOSTILE_REVIEWER)).toHaveLength(2);
    // The reviewer handle did not manage to add an org:resource attribute of its own.
    expect(values("org:resource")).not.toContain("root");
    expect(values("org:resource")).toHaveLength(5 + 1); // five events + the global declaration
  });

  it("format=json returns the EventLog itself, as a download", async () => {
    const { GET } = await import("@/app/api/insights/event-log/route");
    const res = await GET(req("/api/insights/event-log?format=json"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="meridian-trace-register.json"');
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as EventLog;
    expect(body).toEqual(expectedLog);
    expect(Object.keys(body).sort()).toEqual(["cases", "degradedCaseIds", "events"]);
    expect(body.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
  });

  it("defaults to json when no format is given, and reads the whole ledger", async () => {
    const { GET } = await import("@/app/api/insights/event-log/route");
    const res = await GET(req("/api/insights/event-log"));
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    expect(await res.json()).toEqual(expectedLog);
    expect(service.listAudit).toHaveBeenCalledWith();
    expect(service.listClaims).toHaveBeenCalledTimes(1);
  });

  it("?inline=1 drops the attachment disposition for both formats", async () => {
    const { GET } = await import("@/app/api/insights/event-log/route");
    for (const format of ["json", "xes"]) {
      const res = await GET(req(`/api/insights/event-log?format=${format}&inline=1`));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-disposition")).toBeNull();
    }
  });

  it.each([["csv"], ["xml"], ["xes.gz"], ["../../etc/passwd"], ["json,xes"], ["<script>"], ["XESX"]])("format=%s is a 400 and the store is never read", async (format) => {
    const { GET } = await import("@/app/api/insights/event-log/route");
    const res = await GET(req(`/api/insights/event-log?format=${encodeURIComponent(format)}`));
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    const body = (await res.json()) as { code: string; error: string; issues: { path: string }[] };
    expect(body.code).toBe("validation_error");
    expect(body.issues.map((i) => i.path)).toEqual(["format"]);
    // The rejected value is not reflected back.
    expect(JSON.stringify(body)).not.toContain(format);
    expect(service.listAudit).not.toHaveBeenCalled();
    expect(service.listClaims).not.toHaveBeenCalled();
  });

  it("accepts the two formats case-insensitively", async () => {
    const { GET } = await import("@/app/api/insights/event-log/route");
    expect((await GET(req("/api/insights/event-log?format=XES"))).headers.get("content-type")).toBe("application/xml; charset=utf-8");
    expect((await GET(req("/api/insights/event-log?format=%20Json%20"))).headers.get("content-type")).toMatch(/^application\/json/);
  });

  it("an unexpected store failure is an opaque 500, never a stack or a partial document", async () => {
    const { GET } = await import("@/app/api/insights/event-log/route");
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    service.listAudit.mockRejectedValue(new Error("disk on fire at /var/data/audit.json"));
    const res = await GET(req("/api/insights/event-log?format=xes"));
    expect(res.status).toBe(500);
    const body = (await res.json()) as { code: string; error: string };
    expect(body.code).toBe("internal_error");
    expect(JSON.stringify(body)).not.toContain("disk on fire");
    expect(logged).toHaveBeenCalledTimes(1);
  });

  it("is read-only: the route exports GET only and runs on the Node runtime, uncached", async () => {
    const mod = (await import("@/app/api/insights/event-log/route")) as Record<string, unknown>;
    expect(Object.keys(mod).sort()).toEqual(["GET", "dynamic", "runtime"]);
    expect(mod.runtime).toBe("nodejs");
    expect(mod.dynamic).toBe("force-dynamic");
  });
});

describe("GET /api/insights/paths", () => {
  it("returns the report, the register summary, the charter version and the cohort status", async () => {
    const { GET } = await import("@/app/api/insights/paths/route");
    const cohort = { loaded: true, seed: 7, claims: 70, plantedEffects: ["3 late reviews"] };
    service.cohortStatus.mockResolvedValue(cohort);
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["charterVersion", "cohort", "paths", "register"]);
    expect(body.charterVersion).toBe(DEFAULT_PROCESS_CHARTER.version);
    expect(body.cohort).toEqual(cohort);
    expect(body.register).toEqual(JSON.parse(JSON.stringify(summarizeEventLog(expectedLog))));
    expect(body.paths).toEqual(JSON.parse(JSON.stringify(computePaths(expectedLog, DEFAULT_PROCESS_CHARTER))));
  });

  it("reports shares as counts: no percentage field anywhere in the payload", async () => {
    const { GET } = await import("@/app/api/insights/paths/route");
    const text = await (await GET()).text();
    expect(text).not.toContain("%");
    expect(text).not.toMatch(/percent|rate"/i);
    const body = JSON.parse(text) as { paths: { caseCount: number; variants: { cases: number }[] } };
    expect(body.paths.variants.reduce((sum, v) => sum + v.cases, 0)).toBe(body.paths.caseCount);
  });

  it("an empty store is a valid, empty report", async () => {
    const { GET } = await import("@/app/api/insights/paths/route");
    service.listClaims.mockResolvedValue([]);
    service.listAudit.mockResolvedValue([]);
    const body = (await (await GET()).json()) as { paths: { caseCount: number; variants: unknown[]; untraversed: unknown[] }; register: { cases: number; events: number } };
    expect(body.paths).toMatchObject({ caseCount: 0, variants: [] });
    expect(body.paths.untraversed).toHaveLength(DEFAULT_PROCESS_CHARTER.edges.length);
    expect(body.register).toMatchObject({ cases: 0, events: 0 });
  });

  it("maps an unexpected failure to an opaque 500", async () => {
    const { GET } = await import("@/app/api/insights/paths/route");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    service.cohortStatus.mockRejectedValue(new Error("boom"));
    const res = await GET();
    expect(res.status).toBe(500);
    expect(((await res.json()) as { code: string }).code).toBe("internal_error");
  });

  it("is read-only: GET only", async () => {
    const mod = (await import("@/app/api/insights/paths/route")) as Record<string, unknown>;
    expect(Object.keys(mod).sort()).toEqual(["GET", "dynamic", "runtime"]);
  });
});
