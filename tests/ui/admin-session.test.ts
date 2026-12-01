/**
 * POST /api/admin/session with no MERIDIAN_ADMIN_TOKEN configured: the answer says whether actions are allowed the way
 * the admin guard (requireAdmin) decides it, by adminTokenRequiredReason. Only local POC mode allows every action; a
 * production deployment and a server with live integrations refuse them (503), and the answer must not claim otherwise.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/admin/session/route";
import { requireAdmin } from "@/app/api/_lib/http";

const signIn = () =>
  POST(new Request("http://localhost/api/admin/session", { method: "POST", body: JSON.stringify({ token: "anything" }), headers: { "content-type": "application/json" } }));
/** A mutating request as the guard sees it (same-origin, no credentials). */
const mutation = () => new Request("http://localhost/api/demo/reset", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
const read = async (res: Response) => (await res.json()) as Record<string, unknown>;

const PRODUCTION = "No admin token is configured, so there is no admin session to start: this deployment is read-only, and actions that change data are refused.";
const LIVE =
  "No admin token is configured, so there is no admin session to start. Live integrations are enabled, so actions that change data are refused until MERIDIAN_ADMIN_TOKEN is set on this server; then sign in with it.";

beforeEach(() => {
  vi.stubEnv("MERIDIAN_ADMIN_TOKEN", "");
  vi.stubEnv("VERCEL_ENV", "");
  vi.stubEnv("MERIDIAN_DEPLOYMENT", "");
  vi.stubEnv("MERIDIAN_LIVE_INTEGRATIONS", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("POST /api/admin/session without an admin token", () => {
  it("local POC mode (not production, every integration mocked): every action is allowed, as the guard allows it", async () => {
    const res = await signIn();
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await read(res)).toEqual({ required: false, message: "No admin token is configured — every action is allowed (POC mode)." });
    expect(requireAdmin(mutation())).toBeNull();
  });

  it.each([
    ["VERCEL_ENV", "production"],
    ["MERIDIAN_DEPLOYMENT", "production"],
  ])("a production deployment (%s=%s): read-only, actions refused, the guard's reason", async (name, value) => {
    vi.stubEnv(name, value);
    const res = await signIn();
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
    const body = await read(res);
    expect(body).toEqual({ required: false, reason: "production", message: PRODUCTION });
    expect(String(body.message)).not.toMatch(/every action is allowed|POC mode|set MERIDIAN_ADMIN_TOKEN/i);

    const refused = requireAdmin(mutation());
    expect(refused?.status).toBe(503);
    expect(await refused?.json()).toMatchObject({ code: "admin_token_not_configured", reason: body.reason });
  });

  it("live integrations outside production: actions refused until the token is set on this server", async () => {
    vi.stubEnv("MERIDIAN_LIVE_INTEGRATIONS", "email");
    vi.stubEnv("RESEND_API_KEY", "re_test_dummy");
    const res = await signIn();
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
    const body = await read(res);
    expect(body).toEqual({ required: false, reason: "live_integrations", message: LIVE });
    expect(String(body.message)).not.toMatch(/every action is allowed|POC mode|read-only/i);

    const refused = requireAdmin(mutation());
    expect(refused?.status).toBe(503);
    expect(await refused?.json()).toMatchObject({ code: "admin_token_not_configured", reason: body.reason });
  });

  it("a production deployment with live integrations is answered as production, as the guard does", async () => {
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("MERIDIAN_LIVE_INTEGRATIONS", "email");
    vi.stubEnv("RESEND_API_KEY", "re_test_dummy");
    const body = await read(await signIn());
    expect(body).toEqual({ required: false, reason: "production", message: PRODUCTION });
    expect(await requireAdmin(mutation())?.json()).toMatchObject({ reason: "production" });
  });

  it("a cross-site request is still refused before any of this", async () => {
    vi.stubEnv("VERCEL_ENV", "production");
    const res = await POST(new Request("http://localhost/api/admin/session", { method: "POST", body: "{}", headers: { "content-type": "application/json", origin: "https://evil.example" } }));
    expect(res.status).toBe(403);
  });
});
