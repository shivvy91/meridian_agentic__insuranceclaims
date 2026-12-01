import { afterEach, describe, expect, it, vi } from "vitest";
import { callApi, extractMessage } from "@/lib/api-client";
import { centsToDollarsInput, dollarsToCents, isoToDateInput, issuesByField, localDateTimeToIso } from "@/lib/forms";

describe("extractMessage", () => {
  it("prefers error, then message, then summary", () => {
    expect(extractMessage({ error: "Nope", message: "ignored" }, "fb")).toBe("Nope");
    expect(extractMessage({ message: "Loaded 5 demo claims" }, "fb")).toBe("Loaded 5 demo claims");
    expect(extractMessage({ summary: "7 pass" }, "fb")).toBe("7 pass");
  });
  it("looks inside nested report/result objects", () => {
    expect(extractMessage({ report: { summary: "All checks pass" }, fresh: true }, "fb")).toBe("All checks pass");
    expect(extractMessage({ result: { message: "ok" } }, "fb")).toBe("ok");
  });
  it("appends validation issues", () => {
    expect(extractMessage({ error: "Invalid request", issues: [{ path: "narrative", message: "required" }] }, "fb")).toBe("Invalid request (narrative: required)");
    expect(extractMessage({ error: "Invalid request: narrative: required", issues: [{ path: "narrative", message: "required" }] }, "fb")).toBe(
      "Invalid request: narrative: required",
    );
  });
  it("falls back for empty or non-object payloads", () => {
    expect(extractMessage(undefined, "Done.")).toBe("Done.");
    expect(extractMessage({ claims: [] }, "Done.")).toBe("Done.");
    expect(extractMessage("plain text", "Done.")).toBe("plain text");
  });
});

describe("callApi", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("POSTs JSON (always a body) and reports the server's message", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ message: "Reset." }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const res = await callApi("/api/demo/reset");
    expect(res).toMatchObject({ ok: true, status: 200, message: "Reset." });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/demo/reset");
    expect(init.method).toBe("POST");
    expect(init.body).toBe("{}");
    expect(new Headers(init.headers).get("content-type")).toBe("application/json");
  });

  it("surfaces errors, 401s, and network failures as messages", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "Claim is closed" }), { status: 409 })));
    expect(await callApi("/x", { body: { a: 1 } })).toMatchObject({ ok: false, status: 409, message: "Claim is closed" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 401 })));
    expect((await callApi("/x")).message).toMatch(/Admin token/);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>oops</html>", { status: 502 })));
    expect((await callApi("/x")).message).toBe("Request failed (HTTP 502).");
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    expect(await callApi("/x")).toMatchObject({ ok: false, status: 0 });
  });

  it("explains the admin guard's refusals in plain words, and leaves other 401s and the JSON alone", async () => {
    // No admin token configured on a production deployment (the public showcase): every action is switched off, so say
    // so, not the env variable the visitor cannot set.
    const error = "MERIDIAN_ADMIN_TOKEN must be configured on a production deployment or when live integrations are enabled.";
    const notConfigured = { error, code: "admin_token_not_configured", reason: "production" };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(notConfigured), { status: 503 })));
    const off = await callApi("/api/demo/seed");
    expect(off).toMatchObject({ ok: false, status: 503, data: notConfigured });
    expect(off.message).toMatch(/^Switched off: this deployment is read-only/);
    expect(off.message).toContain("run Meridian locally");
    expect(off.message).not.toContain("MERIDIAN_ADMIN_TOKEN");

    // Live integrations on a server outside production (typically a local run): it is not read-only and the person at
    // the button already runs Meridian, so name the token to set and where to sign in.
    const liveLocal = { error, code: "admin_token_not_configured", reason: "live_integrations" };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(liveLocal), { status: 503 })));
    const refused = await callApi("/api/demo/seed");
    expect(refused).toMatchObject({ ok: false, status: 503, data: liveLocal });
    expect(refused.message).toBe(
      "Live integrations are enabled and no MERIDIAN_ADMIN_TOKEN is configured on this server, so actions that change data are refused; set one and sign in on Integrations & Ops.",
    );
    expect(refused.message).not.toMatch(/read-only|run Meridian locally/);

    // No (or an unrecognized) reason: wording that is true on a production deployment and on a live-integration run alike.
    for (const unexplained of [{ error, code: "admin_token_not_configured" }, { error, code: "admin_token_not_configured", reason: "something_else" }]) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(unexplained), { status: 503 })));
      const neutral = await callApi("/api/demo/seed");
      expect(neutral).toMatchObject({ ok: false, status: 503, data: unexplained });
      expect(neutral.message).toBe(
        "Switched off: this server needs an admin token (it is a production deployment or has live integrations enabled) and none is configured, so actions that change data are refused.",
      );
      expect(neutral.message).not.toMatch(/read-only|run Meridian locally/);
    }

    // requireAdmin's 401 carries WWW-Authenticate: the visitor needs an admin session, not a curl header.
    const guard401 = { error: "This action needs an admin session: in a browser, sign in on Integrations & Ops; API clients send Authorization: Bearer <MERIDIAN_ADMIN_TOKEN>.", code: "unauthorized" };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(guard401), { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="meridian"' } })));
    const denied = await callApi("/api/demo/seed");
    expect(denied).toMatchObject({ ok: false, status: 401, data: guard401 });
    expect(denied.message).toBe("Actions that change data need an admin session (owner: sign in on Integrations & Ops).");

    // The sign-in form's own 401 (same code, no WWW-Authenticate) keeps the server's message.
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "That admin token is not valid.", code: "unauthorized" }), { status: 401 })));
    expect((await callApi("/api/admin/session", { body: { token: "nope" } })).message).toBe("That admin token is not valid.");

    // Any other 503 keeps the server's message.
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "Upstream down", code: "unavailable" }), { status: 503 })));
    expect((await callApi("/x")).message).toBe("Upstream down");
  });
});

describe("form conversions", () => {
  it("parses dollars to integer cents without float error", () => {
    expect(dollarsToCents("3,180.00")).toBe(318_000);
    expect(dollarsToCents("$16200")).toBe(1_620_000);
    expect(dollarsToCents("1.005")).toBeNull();
    expect(dollarsToCents("0.29")).toBe(29);
    expect(dollarsToCents("12.5")).toBe(1_250);
    expect(dollarsToCents("")).toBeUndefined();
    expect(dollarsToCents("-5")).toBeNull();
    expect(dollarsToCents("abc")).toBeNull();
  });
  it("round-trips cents to an input value", () => {
    expect(centsToDollarsInput(318_000)).toBe("3180.00");
    expect(centsToDollarsInput(undefined)).toBe("");
  });
  it("converts dates for inputs", () => {
    expect(isoToDateInput("2026-11-27T10:00:00.000Z")).toBe("2026-11-27");
    expect(isoToDateInput("bad")).toBe("");
    expect(localDateTimeToIso("")).toBeUndefined();
    expect(localDateTimeToIso("2026-11-27T10:30")).toMatch(/^2026-11-2\dT\d\d:30:00\.000Z$/);
  });
  it("maps API issues to the first message per top-level field", () => {
    expect(
      issuesByField([
        { path: "narrative", message: "required" },
        { path: "attachments.0.name", message: "name required" },
        { path: "narrative", message: "second" },
        { path: "", message: "whole body" },
        "junk",
      ]),
    ).toEqual({ narrative: "required", attachments: "name required", _form: "whole body" });
    expect(issuesByField(undefined)).toEqual({});
  });
});
