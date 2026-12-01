import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { adminTokenMandatory, adminTokenRequiredReason, handleError, intParam, issueAdminSession, json, readBodyText, readCookie, readJson, requireAdmin, safeEqual, verifyAdminSession } from "@/app/api/_lib/http";
import { loadConfig } from "@/core/config";
import { ConflictError, NotFoundError, ValidationError } from "@/core/errors";

async function body(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

const post = (payload: string | undefined, headers: Record<string, string> = {}) =>
  new Request("http://localhost/api/x", { method: "POST", body: payload, headers: { "content-type": "application/json", ...headers } });

describe("json", () => {
  it("serializes data with no-store caching and an optional status", async () => {
    const res = json({ ok: true }, 201);
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await body(res)).toEqual({ ok: true });
  });
  it("accepts a ResponseInit and keeps caller headers", () => {
    const res = json({}, { status: 202, headers: { "X-Test": "1", "Cache-Control": "private" } });
    expect(res.status).toBe(202);
    expect(res.headers.get("x-test")).toBe("1");
    expect(res.headers.get("cache-control")).toBe("private");
  });
});

describe("handleError", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => errorSpy.mockRestore());

  it("maps ValidationError to 400 with issues", async () => {
    const res = handleError(new ValidationError("bad input", [{ path: "narrative", message: "required" }]));
    expect(res.status).toBe(400);
    expect(await body(res)).toEqual({ error: "bad input", code: "validation_error", issues: [{ path: "narrative", message: "required" }] });
  });

  it("maps NotFoundError to 404 and ConflictError to 409", async () => {
    const nf = handleError(new NotFoundError("Claim CLM-1 not found"));
    expect(nf.status).toBe(404);
    expect((await body(nf)).error).toBe("Claim CLM-1 not found");
    const cf = handleError(new ConflictError("already decided"));
    expect(cf.status).toBe(409);
    expect((await body(cf)).code).toBe("conflict");
  });

  it("maps ZodError to 400 with flattened issues", async () => {
    const result = z.object({ a: z.object({ b: z.number() }) }).safeParse({ a: { b: "x" } });
    expect(result.success).toBe(false);
    const res = handleError(result.error);
    expect(res.status).toBe(400);
    const b = await body(res);
    expect(b.code).toBe("validation_error");
    expect(b.issues).toEqual([expect.objectContaining({ path: "a.b" })]);
  });

  it("hides unexpected errors behind an opaque 500 (no message, no stack)", async () => {
    const err = new Error("db password is hunter2");
    const res = handleError(err);
    expect(res.status).toBe(500);
    const b = await body(res);
    expect(b.error).toBe("Internal server error");
    expect(b.code).toBe("internal_error");
    expect(typeof b.errorId).toBe("string");
    const raw = JSON.stringify(b);
    expect(raw).not.toContain("hunter2");
    expect(raw).not.toContain("at ");
    expect(errorSpy).toHaveBeenCalled();
  });

  it("handles non-Error throwables", () => {
    expect(handleError("boom").status).toBe(500);
    expect(handleError(undefined).status).toBe(500);
  });
});

describe("requireAdmin", () => {
  const original = process.env.MERIDIAN_ADMIN_TOKEN;
  afterEach(() => {
    if (original === undefined) delete process.env.MERIDIAN_ADMIN_TOKEN;
    else process.env.MERIDIAN_ADMIN_TOKEN = original;
  });

  it("allows every request when no admin token is configured (POC mode)", () => {
    delete process.env.MERIDIAN_ADMIN_TOKEN;
    expect(requireAdmin(post("{}"))).toBeNull();
  });

  it("reads MERIDIAN_ADMIN_TOKEN from the environment", async () => {
    process.env.MERIDIAN_ADMIN_TOKEN = "s3cret-token";
    const denied = requireAdmin(post("{}"));
    expect(denied?.status).toBe(401);
    expect(denied?.headers.get("www-authenticate")).toContain("Bearer");
    const b = await body(denied as Response);
    expect(b.code).toBe("unauthorized");
    expect(JSON.stringify(b)).not.toContain("s3cret-token");
    expect(requireAdmin(post("{}", { authorization: "Bearer s3cret-token" }))).toBeNull();
  });

  it("accepts a matching bearer token (case-insensitive scheme)", () => {
    expect(requireAdmin(post("{}", { authorization: "bearer tok" }), "tok")).toBeNull();
    expect(requireAdmin(post("{}", { authorization: "Bearer tok" }), "tok")).toBeNull();
  });

  it("accepts a valid signed session cookie and rejects the raw token or an expired session", () => {
    const now = Date.UTC(2026, 10, 29);
    const session = issueAdminSession("a b;c", 3600, now);
    expect(requireAdmin(post("{}", { cookie: `theme=dark; meridian_admin=${encodeURIComponent(session)}` }), "a b;c", { nowMs: now })).toBeNull();
    // The raw token is never accepted as a cookie value.
    expect(requireAdmin(post("{}", { cookie: "meridian_admin=a%20b%3Bc" }), "a b;c", { nowMs: now })?.status).toBe(401);
    // Expired sessions are rejected server-side.
    expect(requireAdmin(post("{}", { cookie: `meridian_admin=${session}` }), "a b;c", { nowMs: now + 3601_000 })?.status).toBe(401);
    // Sessions die when the token rotates.
    expect(verifyAdminSession(session, "rotated-token", now)).toBe(false);
    // Tampered expiry invalidates the MAC.
    const [, exp, mac] = session.split(".");
    expect(verifyAdminSession(`v1.${Number(exp) + 9999}.${mac}`, "a b;c", now)).toBe(false);
  });

  it("rejects wrong, empty, or differently sized credentials", () => {
    expect(requireAdmin(post("{}", { authorization: "Bearer nope" }), "tok")?.status).toBe(401);
    expect(requireAdmin(post("{}", { authorization: "Bearer tok-but-longer" }), "tok")?.status).toBe(401);
    expect(requireAdmin(post("{}", { authorization: "Basic tok" }), "tok")?.status).toBe(401);
    expect(requireAdmin(post("{}", { cookie: "meridian_admin=" }), "tok")?.status).toBe(401);
    expect(requireAdmin(post("{}", { cookie: "other_meridian_admin=tok" }), "tok")?.status).toBe(401);
  });

  it("accepts when either credential matches", () => {
    expect(requireAdmin(post("{}", { authorization: "Bearer wrong", cookie: `meridian_admin=${issueAdminSession("tok", 60)}` }), "tok")).toBeNull();
    expect(requireAdmin(post("{}", { authorization: "Bearer tok", cookie: "meridian_admin=garbage" }), "tok")).toBeNull();
  });

  it("rejects cross-site browser requests before checking credentials (CSRF)", () => {
    expect(requireAdmin(post("{}", { "sec-fetch-site": "cross-site", authorization: "Bearer tok" }), "tok")?.status).toBe(403);
    expect(requireAdmin(post("{}", { origin: "https://evil.example" }), undefined)?.status).toBe(403);
    expect(requireAdmin(post("{}", { origin: "null" }), undefined)?.status).toBe(403);
    // Same-origin browser requests and non-browser clients pass through to the credential check.
    expect(requireAdmin(post("{}", { "sec-fetch-site": "same-origin", authorization: "Bearer tok" }), "tok")).toBeNull();
    expect(requireAdmin(post("{}", { authorization: "Bearer tok" }), "tok")).toBeNull();
  });

  it("fails closed without a token on production or with live integrations, open only in local POC mode", () => {
    const config = loadConfig();
    expect(requireAdmin(post("{}"), undefined, { config, env: {} })).toBeNull();
    expect(requireAdmin(post("{}"), undefined, { config, env: { VERCEL_ENV: "production" } })?.status).toBe(503);
    expect(requireAdmin(post("{}"), undefined, { config, env: { MERIDIAN_DEPLOYMENT: "production" } })?.status).toBe(503);
    const live = { ...config, email: { ...config.email, live: true } };
    expect(adminTokenMandatory(live, {})).toBe(true);
    expect(requireAdmin(post("{}"), undefined, { config: live, env: {} })?.status).toBe(503);
  });

  it("says in the 503 why a token is required: a production deployment, or live integrations outside production", async () => {
    const config = loadConfig();
    const mocked = { ...config, stripe: { ...config.stripe, live: false }, salesforce: { ...config.salesforce, live: false }, email: { ...config.email, live: false }, vercel: { ...config.vercel, live: false } };
    const live = { ...mocked, stripe: { ...mocked.stripe, live: true } };
    const error = "MERIDIAN_ADMIN_TOKEN must be configured on a production deployment or when live integrations are enabled.";

    expect(adminTokenRequiredReason(mocked, {})).toBeUndefined();
    expect(adminTokenRequiredReason(mocked, { VERCEL_ENV: "production" })).toBe("production");
    expect(adminTokenRequiredReason(mocked, { MERIDIAN_DEPLOYMENT: "production" })).toBe("production");
    expect(adminTokenRequiredReason(live, {})).toBe("live_integrations");
    expect(adminTokenRequiredReason(live, { VERCEL_ENV: "preview" })).toBe("live_integrations");
    // Production wins when both apply: the visitor of a production deployment cannot configure the server.
    expect(adminTokenRequiredReason(live, { VERCEL_ENV: "production" })).toBe("production");

    const showcase = requireAdmin(post("{}"), undefined, { config: mocked, env: { VERCEL_ENV: "production" } }) as Response;
    expect(showcase.status).toBe(503);
    expect(await body(showcase)).toEqual({ error, code: "admin_token_not_configured", reason: "production" });

    const local = requireAdmin(post("{}"), undefined, { config: live, env: {} }) as Response;
    expect(local.status).toBe(503);
    expect(local.headers.get("cache-control")).toBe("no-store");
    expect(local.headers.has("www-authenticate")).toBe(false);
    expect(await body(local)).toEqual({ error, code: "admin_token_not_configured", reason: "live_integrations" });
  });
});

describe("body limits and content type", () => {
  it("enforces the size limit while streaming a body without Content-Length", async () => {
    const chunk = new Uint8Array(64 * 1024).fill(97);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 10) return controller.close();
        sent++;
        controller.enqueue(chunk);
      },
    });
    const req = new Request("http://localhost/api/x", { method: "POST", body: stream, duplex: "half" } as RequestInit);
    await expect(readBodyText(req, 128 * 1024)).rejects.toThrow(/exceeds/);
    expect(sent).toBeLessThan(10); // stopped reading early
  });

  it("requires application/json for non-empty JSON bodies (blocks text/plain form CSRF)", async () => {
    const schema = z.object({ a: z.number() });
    const plain = new Request("http://localhost/api/x", { method: "POST", body: '{"a":1}', headers: { "content-type": "text/plain" } });
    await expect(readJson(plain, schema)).rejects.toBeInstanceOf(ValidationError);
    const ok = new Request("http://localhost/api/x", { method: "POST", body: '{"a":1}', headers: { "content-type": "application/json; charset=utf-8" } });
    await expect(readJson(ok, schema)).resolves.toEqual({ a: 1 });
  });
});

describe("safeEqual / readCookie", () => {
  it("compares strings of any length", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "abcd")).toBe(false);
    expect(safeEqual("", "")).toBe(true);
  });
  it("parses named cookies and tolerates malformed encoding", () => {
    expect(readCookie("a=1; b=2", "b")).toBe("2");
    expect(readCookie("a=1", "b")).toBeUndefined();
    expect(readCookie(null, "a")).toBeUndefined();
    expect(readCookie("a=%E0%A4%A", "a")).toBe("%E0%A4%A");
  });
});

describe("readJson", () => {
  const schema = z.object({ name: z.string().min(1), count: z.number().int().default(1) });

  it("parses and validates (applying schema defaults)", async () => {
    await expect(readJson(post('{"name":"x"}'), schema)).resolves.toEqual({ name: "x", count: 1 });
  });

  it("treats an empty body as {}", async () => {
    const optional = z.object({ asOf: z.string().optional() });
    await expect(readJson(post(undefined), optional)).resolves.toEqual({});
    await expect(readJson(post("   "), optional)).resolves.toEqual({});
  });

  it("throws ValidationError on malformed JSON", async () => {
    const err = await readJson(post("{not json"), schema).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).message).toMatch(/valid JSON/);
  });

  it("throws ValidationError listing schema issues with dotted paths", async () => {
    const err = await readJson(post('{"name":"","count":1.5}'), schema).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    const paths = (err as ValidationError).issues.map((i) => i.path).sort();
    expect(paths).toEqual(["count", "name"]);
    expect(handleError(err).status).toBe(400);
  });

  it("rejects oversize bodies", async () => {
    const big = JSON.stringify({ name: "x".repeat(300 * 1024) });
    const err = await readJson(post(big), schema).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).message).toMatch(/exceeds/);
  });
});

describe("intParam", () => {
  it("parses optional bounded integers", () => {
    const url = new URL("http://x/api?limit=50&bad=abc&neg=-1&blank=");
    expect(intParam(url, "limit")).toBe(50);
    expect(intParam(url, "missing")).toBeUndefined();
    expect(intParam(url, "blank")).toBeUndefined();
    expect(() => intParam(url, "bad")).toThrow(ValidationError);
    expect(() => intParam(url, "neg")).toThrow(ValidationError);
    expect(() => intParam(url, "limit", { max: 10 })).toThrow(ValidationError);
  });
});
