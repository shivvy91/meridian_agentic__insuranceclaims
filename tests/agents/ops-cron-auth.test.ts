import { describe, expect, it } from "vitest";
import { authorizeCronRequest, bearerToken, constantTimeEqual } from "@/agents/ops/cron-auth";

const SECRET = "cron_9f8e7d6c5b4a";

describe("authorizeCronRequest", () => {
  it("with CRON_SECRET set, accepts exactly `Bearer <secret>` in any environment", () => {
    for (const vercelEnv of ["production", "preview", undefined]) {
      expect(authorizeCronRequest({ authorization: `Bearer ${SECRET}`, cronSecret: SECRET, vercelEnv })).toEqual({ ok: true, via: "bearer" });
    }
    expect(authorizeCronRequest({ authorization: `bearer ${SECRET}`, cronSecret: SECRET, vercelEnv: "production" }).ok).toBe(true);
  });

  it("with CRON_SECRET set, rejects missing, malformed and wrong credentials", () => {
    const check = (authorization: string | null) => authorizeCronRequest({ authorization, cronSecret: SECRET, vercelEnv: "production" });
    expect(check(null)).toEqual({ ok: false, status: 401, reason: "missing_authorization" });
    expect(check("")).toMatchObject({ reason: "missing_authorization" });
    expect(check(`Basic ${SECRET}`)).toMatchObject({ reason: "missing_authorization" });
    expect(check(`Bearer ${SECRET} extra`)).toMatchObject({ reason: "missing_authorization" });
    expect(check("Bearer wrong")).toEqual({ ok: false, status: 401, reason: "invalid_authorization" });
    expect(check(`Bearer ${SECRET}x`)).toMatchObject({ reason: "invalid_authorization" });
    expect(check(`Bearer ${SECRET.slice(0, -1)}`)).toMatchObject({ reason: "invalid_authorization" });
  });

  it("without CRON_SECRET, fails closed in production and stays open elsewhere", () => {
    expect(authorizeCronRequest({ authorization: null, cronSecret: undefined, vercelEnv: "production" })).toEqual({ ok: false, status: 401, reason: "cron_secret_not_configured" });
    expect(authorizeCronRequest({ authorization: "Bearer anything", cronSecret: "   ", vercelEnv: "production" })).toMatchObject({ reason: "cron_secret_not_configured" });
    for (const vercelEnv of ["preview", "development", undefined]) {
      expect(authorizeCronRequest({ authorization: null, cronSecret: undefined, vercelEnv })).toEqual({ ok: true, via: "open_outside_production" });
    }
  });

  it("never echoes the secret or the presented token", () => {
    const results = [
      authorizeCronRequest({ authorization: "Bearer guess-123", cronSecret: SECRET, vercelEnv: "production" }),
      authorizeCronRequest({ authorization: `Bearer ${SECRET}`, cronSecret: SECRET, vercelEnv: "production" }),
    ];
    for (const r of results) expect(JSON.stringify(r)).not.toMatch(new RegExp(`${SECRET}|guess-123`));
  });
});

describe("cron auth helpers", () => {
  it("extracts bearer tokens", () => {
    expect(bearerToken("Bearer abc")).toBe("abc");
    expect(bearerToken("  BEARER   abc  ")).toBe("abc");
    expect(bearerToken("Bearer")).toBeUndefined();
    expect(bearerToken("Token abc")).toBeUndefined();
    expect(bearerToken(undefined)).toBeUndefined();
  });

  it("compares strings in constant time regardless of length", () => {
    expect(constantTimeEqual("same", "same")).toBe(true);
    expect(constantTimeEqual("same", "Same")).toBe(false);
    expect(constantTimeEqual("short", "a much longer string")).toBe(false);
    expect(constantTimeEqual("", "")).toBe(true);
  });
});
